import type Dockerode from "dockerode";

/**
 * Swarm releases a standalone container's overlay address when the Docker
 * daemon stops, and on the next start a service task can take it, so Traefik
 * fails to attach and never binds its ports. An address outside the network's
 * `IPRange` is never handed to a task, so Traefik attaches at one of those.
 */
export const TRAEFIK_NETWORK = "dokploy-network";
export const MAX_RESERVED_ATTEMPTS = 8;
/** Total time the recreate spends on reserved addresses before attaching dynamically. */
export const RESERVED_ATTACH_BUDGET_MS = 60_000;

const toInt = (ip: string): number | null => {
	const parts = ip.split(".");
	if (parts.length !== 4) return null;
	let value = 0;
	for (const part of parts) {
		if (!/^\d{1,3}$/.test(part)) return null;
		const octet = Number(part);
		if (octet > 255) return null;
		value = value * 256 + octet;
	}
	return value;
};

const toIp = (value: number) =>
	[24, 16, 8, 0].map((shift) => Math.floor(value / 2 ** shift) % 256).join(".");

const parseCidr = (cidr: string) => {
	const [ip, bitsText] = cidr.split("/");
	const base = ip ? toInt(ip) : null;
	const bits = Number(bitsText);
	if (base === null || !Number.isInteger(bits) || bits < 1 || bits > 30) {
		return null;
	}
	const size = 2 ** (32 - bits);
	const first = base - (base % size);
	return { first, last: first + size - 1 };
};

/**
 * Addresses Traefik may take, best first: the reserved address it already
 * holds, then the highest addresses of the subnet outside the dynamic range.
 * Empty when the network has no dynamic range, which leaves every address to
 * Swarm and keeps the dynamic attachment.
 */
export const traefikAddressCandidates = ({
	subnet,
	ipRange,
	gateway,
	current,
	limit = MAX_RESERVED_ATTEMPTS,
}: {
	subnet?: string;
	ipRange?: string;
	gateway?: string;
	current?: string;
	limit?: number;
}): string[] => {
	const network = subnet ? parseCidr(subnet) : null;
	const dynamic = ipRange ? parseCidr(ipRange) : null;
	if (!network || !dynamic) return [];
	const gatewayInt = gateway ? toInt(gateway) : null;
	const isReserved = (value: number) =>
		value > network.first &&
		value < network.last &&
		value !== gatewayInt &&
		(value < dynamic.first || value > dynamic.last);

	const candidates: string[] = [];
	const currentInt = current ? toInt(current) : null;
	if (currentInt !== null && isReserved(currentInt)) {
		candidates.push(toIp(currentInt));
	}
	let value = network.last - 1;
	while (value > network.first && candidates.length < limit) {
		if (value >= dynamic.first && value <= dynamic.last) {
			value = dynamic.first - 1;
			continue;
		}
		if (value !== currentInt && isReserved(value)) {
			candidates.push(toIp(value));
		}
		value--;
	}
	return candidates;
};

/**
 * Reads the network's IPv4 plan and Traefik's current address before a
 * recreate. A Swarm worker shows the overlay only while something on it is
 * attached, so after Traefik failed to attach the plan can be unreadable; the
 * container still records the address it asked for, and that is tried first.
 */
export const readTraefikAddressCandidates = async (
	docker: Dockerode,
	containerName: string,
): Promise<string[]> => {
	let current: string | undefined;
	try {
		const container = await docker.getContainer(containerName).inspect();
		const endpoint = container.NetworkSettings?.Networks?.[TRAEFIK_NETWORK];
		current = endpoint?.IPAMConfig?.IPv4Address || endpoint?.IPAddress;
	} catch {}
	try {
		const network = await docker.getNetwork(TRAEFIK_NETWORK).inspect();
		const configs: Array<Record<string, string>> = network.IPAM?.Config ?? [];
		const config = configs.find((entry) => entry.Subnet?.includes("."));
		return traefikAddressCandidates({
			subnet: config?.Subnet,
			ipRange: config?.IPRange,
			gateway: config?.Gateway,
			current,
		});
	} catch {
		console.log(
			`${TRAEFIK_NETWORK} plan unreadable on this node; retrying Traefik's recorded address ${current ?? "(none)"}`,
		);
		return current ? [current] : [];
	}
};

/**
 * Start failures that no other overlay address can fix (a host port or bind
 * mount problem), so trying further reserved addresses only extends downtime.
 */
export const isHostStartFailure = (error: unknown) =>
	/port is already allocated|failed to bind host port|bind: address already in use|bind source path/i.test(
		error instanceof Error ? error.message : String(error),
	);
