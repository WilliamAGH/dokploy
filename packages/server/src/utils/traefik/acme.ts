import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { domainToASCII } from "node:url";
import * as serverConstants from "@dokploy/server/constants";
import { quote } from "shell-quote";
import { parse } from "yaml";
import { z } from "zod";
import * as execProcess from "../process/execAsync";
import type { MainTraefikConfig } from "./types";

export const prunedAcmeEntrySchema = z.object({
	resolver: z.string(),
	main: z.string(),
	sans: z.array(z.string()),
	storagePath: z.string(),
});

export const traefikAcmeStorageResultSchema = z.object({
	storagePath: z.string(),
	sizeBytes: z.number().int().nonnegative(),
	total: z.number().int().nonnegative(),
	kept: z.number().int().nonnegative(),
	pruned: z.array(prunedAcmeEntrySchema),
});

export const pruneTraefikAcmeResultSchema = z.object({
	dryRun: z.boolean(),
	restarted: z.boolean(),
	scheduled: z.boolean(),
	total: z.number().int().nonnegative(),
	kept: z.number().int().nonnegative(),
	pruned: z.array(prunedAcmeEntrySchema),
	storages: z.array(traefikAcmeStorageResultSchema),
});

export type PrunedAcmeEntry = z.infer<typeof prunedAcmeEntrySchema>;
export type TraefikAcmeStorageResult = z.infer<
	typeof traefikAcmeStorageResultSchema
>;
export type PruneTraefikAcmeResult = z.infer<
	typeof pruneTraefikAcmeResultSchema
>;

export interface AcmePrunePlan
	extends Omit<TraefikAcmeStorageResult, "sizeBytes"> {
	nextJson: string;
}

interface RawRouterEntry {
	rule?: string;
	status?: string;
	using?: string[];
	entryPoints?: string[];
	tls?: {
		certResolver?: string;
		domains?: Array<{ main?: string; sans?: string[] }>;
	};
}

interface RawTraefikData {
	routers?: Record<string, RawRouterEntry>;
	tcpRouters?: Record<string, RawRouterEntry>;
}

interface AcmeCertificateRecord {
	domain?: { main?: string; Main?: string; sans?: string[]; SANs?: string[] };
	Domain?: { main?: string; Main?: string; sans?: string[]; SANs?: string[] };
	[key: string]: unknown;
}

type AcmeStoreFile = Record<
	string,
	{
		Account?: unknown;
		Certificates?: AcmeCertificateRecord[] | null;
		[key: string]: unknown;
	}
>;

const DEFAULT_ACME_RESOLVER = "letsencrypt";
const DEFAULT_ACME_STORAGE_PATH = "/etc/dokploy/traefik/dynamic/acme.json";
const SWARM_WAIT_TIMEOUT_MS = 30_000;
const SWARM_WAIT_POLL_MS = 500;

const hostLocks = new Map<string, Promise<unknown>>();

const shellLiteral = (value: string) => `'${value.replaceAll("'", `'"'"'`)}'`;

export const normalizeHost = (host: string): string => {
	const cleaned = host.trim().toLowerCase().replace(/\.+$/, "");
	if (!cleaned || cleaned === "*") return cleaned;
	if (cleaned.startsWith("*.")) {
		const ascii = domainToASCII(cleaned.slice(2));
		return ascii ? `*.${ascii}` : cleaned;
	}
	return domainToASCII(cleaned) || cleaned;
};

const extractDomainHosts = (
	domains?: Array<{ main?: string; sans?: string[] }>,
) => (domains ?? []).flatMap((d) => [d.main ?? "", ...(d.sans ?? [])]);

const extractHostsFromRule = (rule: string): string[] =>
	Array.from(rule.matchAll(/(?:Host|HostSNI)\s*\(([^)]+)\)/gi)).flatMap((m) =>
		Array.from((m[1] ?? "").matchAll(/[`"']([^`"']+)[`"']/g))
			.map((t) => normalizeHost(t[1] ?? ""))
			.filter((h) => Boolean(h) && h !== "*"),
	);

export const discoverAcmeStorages = (
	traefikConfig: MainTraefikConfig | null | undefined,
): Array<{ storagePath: string; resolvers: string[] }> => {
	const byPath = new Map<string, string[]>();
	for (const [name, config] of Object.entries(
		traefikConfig?.certificatesResolvers ?? {},
	)) {
		const storage = config?.acme?.storage?.trim();
		if (storage) byPath.set(storage, [...(byPath.get(storage) ?? []), name]);
	}
	if (byPath.size === 0) {
		byPath.set(DEFAULT_ACME_STORAGE_PATH, [DEFAULT_ACME_RESOLVER]);
	}
	return Array.from(byPath, ([storagePath, resolvers]) => ({
		storagePath,
		resolvers,
	}));
};

export const collectActiveAcmeHosts = (
	rawData: RawTraefikData,
	traefikConfig?: MainTraefikConfig | null,
): Map<string, Set<string>> => {
	if (
		!rawData ||
		typeof rawData !== "object" ||
		(!rawData.routers && !rawData.tcpRouters)
	) {
		throw new Error("Traefik /api/rawdata returned no router map");
	}
	const defaultResolverByEntryPoint = new Map<string, string>();
	const byResolver = new Map<string, Set<string>>();
	const record = (resolver: string, host: string) => {
		const normalized = normalizeHost(host);
		if (!normalized || normalized === "*") return;
		const set = byResolver.get(resolver) ?? new Set<string>();
		set.add(normalized);
		byResolver.set(resolver, set);
	};

	for (const [epName, ep] of Object.entries(traefikConfig?.entryPoints ?? {})) {
		const resolver = ep?.http?.tls?.certResolver;
		if (!resolver) continue;
		defaultResolverByEntryPoint.set(epName, resolver);
		for (const h of extractDomainHosts(ep?.http?.tls?.domains)) {
			record(resolver, h);
		}
	}

	// Retain all routers in /api/rawdata (including status: "disabled" during transient backend
	// outages) because Traefik ACME tracks merged dynamic config rather than live backend health.
	for (const router of [
		...Object.values(rawData.routers ?? {}),
		...Object.values(rawData.tcpRouters ?? {}),
	]) {
		if (!router) continue;
		const entryPoints = [
			...(router.using ?? []),
			...(router.entryPoints ?? []),
		];
		const resolvers = new Set<string>(
			router.tls?.certResolver
				? [router.tls.certResolver]
				: router.tls
					? entryPoints
							.map((ep) => defaultResolverByEntryPoint.get(ep))
							.filter((r): r is string => Boolean(r))
					: [],
		);
		if (resolvers.size === 0) continue;
		const hosts = [
			...(router.rule ? extractHostsFromRule(router.rule) : []),
			...extractDomainHosts(router.tls?.domains),
		];
		for (const resolver of resolvers) {
			for (const host of hosts) record(resolver, host);
		}
	}

	return byResolver;
};

const hostMatchesCert = (activeHost: string, certHost: string) =>
	activeHost === certHost ||
	(certHost.startsWith("*.") &&
		activeHost.indexOf(".") > 0 &&
		activeHost.slice(activeHost.indexOf(".") + 1) === certHost.slice(2));

const matchesAny = (certDomains: string[], candidates: Set<string>) =>
	certDomains.some((c) => {
		for (const h of candidates) if (hostMatchesCert(h, c)) return true;
		return false;
	});

export const planAcmePrune = (
	acmeJsonRaw: string,
	activeByResolver: Map<string, Set<string>>,
	options: { storagePath: string; resolvers?: string[]; hosts?: string[] },
): AcmePrunePlan => {
	const parsed = JSON.parse(acmeJsonRaw) as AcmeStoreFile;
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new Error(`Invalid acme.json structure at ${options.storagePath}`);
	}
	const hostFilter = options.hosts?.length
		? new Set(options.hosts.map(normalizeHost).filter(Boolean))
		: null;
	const resolverScope = options.resolvers?.length
		? new Set(options.resolvers)
		: null;

	const nextStore: AcmeStoreFile = {};
	const pruned: PrunedAcmeEntry[] = [];
	let total = 0;
	let kept = 0;

	for (const [resolverName, resolverData] of Object.entries(parsed)) {
		if (
			!resolverData ||
			typeof resolverData !== "object" ||
			!Array.isArray(resolverData.Certificates) ||
			(resolverScope && !resolverScope.has(resolverName))
		) {
			nextStore[resolverName] = resolverData;
			continue;
		}
		const activeHosts = activeByResolver.get(resolverName) ?? new Set<string>();
		const retained: AcmeCertificateRecord[] = [];
		for (const cert of resolverData.Certificates) {
			total += 1;
			const d = cert.domain ?? cert.Domain;
			const main = normalizeHost(d?.main ?? d?.Main ?? "");
			const rawSans = d?.sans ?? d?.SANs;
			const sans = Array.isArray(rawSans)
				? rawSans.map(normalizeHost).filter(Boolean)
				: [];
			const certDomains = [main, ...sans].filter(Boolean);
			if (
				certDomains.length > 0 &&
				!matchesAny(certDomains, activeHosts) &&
				(!hostFilter || matchesAny(certDomains, hostFilter))
			) {
				pruned.push({
					resolver: resolverName,
					main,
					sans,
					storagePath: options.storagePath,
				});
			} else {
				retained.push(cert);
				kept += 1;
			}
		}
		nextStore[resolverName] = { ...resolverData, Certificates: retained };
	}

	return {
		storagePath: options.storagePath,
		total,
		kept,
		pruned,
		nextJson: `${JSON.stringify(nextStore, null, 2)}\n`,
	};
};

const runHost = (command: string, serverId?: string) =>
	serverId
		? execProcess.execAsyncRemote(serverId, command)
		: execProcess.execAsync(command);

const readHostFile = async (
	filePath: string,
	serverId?: string,
): Promise<string | null> => {
	if (!serverId) {
		return fs.existsSync(filePath) ? fs.readFileSync(filePath, "utf8") : null;
	}
	const { stdout } = await execProcess.execAsyncRemote(
		serverId,
		`if [ -f ${shellLiteral(filePath)} ]; then cat ${shellLiteral(filePath)}; else printf '__DOKPLOY_MISSING_FILE__'; fi`,
	);
	return stdout === "__DOKPLOY_MISSING_FILE__" ? null : stdout;
};

const writeHostAcmeAtomic = async (
	filePath: string,
	content: string,
	serverId?: string,
): Promise<void> => {
	const { MAIN_TRAEFIK_PATH } = serverConstants.paths(Boolean(serverId));
	// Stage outside dynamic/ so Traefik's watcher never observes a partial write, and create
	// the temp file with mode 0600 before writing private keys so they are never world-readable.
	const stageDir = filePath.startsWith(`${MAIN_TRAEFIK_PATH}/`)
		? MAIN_TRAEFIK_PATH
		: path.dirname(filePath);
	const tmpPath = path.posix.join(
		stageDir,
		`.acme-prune-${randomBytes(8).toString("hex")}.tmp`,
	);
	if (!serverId) {
		try {
			fs.writeFileSync(tmpPath, content, { mode: 0o600, encoding: "utf8" });
			fs.chmodSync(tmpPath, 0o600);
			fs.renameSync(tmpPath, filePath);
		} catch (error) {
			fs.rmSync(tmpPath, { force: true });
			throw error;
		}
		return;
	}
	try {
		await execProcess.execAsyncRemote(
			serverId,
			`install -m 600 /dev/null ${shellLiteral(tmpPath)}`,
		);
		await execProcess.writeFileRemote(serverId, tmpPath, content);
		await execProcess.execAsyncRemote(
			serverId,
			`chmod 600 ${shellLiteral(tmpPath)} && mv -f ${shellLiteral(tmpPath)} ${shellLiteral(filePath)}`,
		);
	} catch (error) {
		await execProcess
			.execAsyncRemote(serverId, `rm -f ${shellLiteral(tmpPath)}`)
			.catch(() => {});
		throw error;
	}
};

const withHostLock = async <T>(
	lockKey: string,
	fn: () => Promise<T>,
): Promise<T> => {
	const previous = hostLocks.get(lockKey) ?? Promise.resolve();
	let release!: () => void;
	const current = new Promise<void>((resolve) => {
		release = resolve;
	});
	const chain = previous.catch(() => {}).then(() => current);
	hostLocks.set(lockKey, chain);
	await previous.catch(() => {});
	try {
		return await fn();
	} finally {
		release();
		if (hostLocks.get(lockKey) === chain) hostLocks.delete(lockKey);
	}
};

const waitForTraefikState = async (
	serverId: string | undefined,
	expectRunning: boolean,
): Promise<void> => {
	const filter = expectRunning
		? `--filter "${serverConstants.TRAEFIK_CONTAINER_NAME_FILTER}" --filter "status=running"`
		: `--filter "${serverConstants.TRAEFIK_CONTAINER_NAME_FILTER}"`;
	const deadline = Date.now() + SWARM_WAIT_TIMEOUT_MS;
	while (Date.now() < deadline) {
		const { stdout } = await runHost(`docker ps -q ${filter}`, serverId);
		if (Boolean(stdout.trim()) === expectRunning) return;
		await execProcess.sleep(SWARM_WAIT_POLL_MS);
	}
	throw new Error(
		`Timed out waiting for dokploy-traefik container to ${expectRunning ? "start" : "stop"}`,
	);
};

const runWithRestore = async <T>(
	stop: () => Promise<void>,
	fn: () => Promise<T>,
	restore: () => Promise<void>,
): Promise<T> => {
	let result!: T;
	let primaryErr: unknown;
	let hasPrimaryErr = false;
	try {
		await stop();
		result = await fn();
	} catch (error) {
		primaryErr = error;
		hasPrimaryErr = true;
	}
	try {
		await restore();
	} catch (restoreErr) {
		if (!hasPrimaryErr) throw restoreErr;
		console.error("[Traefik ACME] Failed to restore Traefik:", restoreErr);
	}
	if (hasPrimaryErr) throw primaryErr;
	return result;
};

const withTraefikStopped = async <T>(
	serverId: string | undefined,
	fn: () => Promise<T>,
): Promise<T> => {
	const { getDockerResourceType, reconnectServicesToTraefik } = await import(
		"../../services/settings"
	);
	const resourceType = await getDockerResourceType("dokploy-traefik", serverId);
	if (resourceType === "service") {
		const { stdout } = await runHost(
			`docker service inspect dokploy-traefik --format '{{if .Spec.Mode.Replicated}}{{.Spec.Mode.Replicated.Replicas}}{{else}}global{{end}}'`,
			serverId,
		);
		const spec = stdout.trim();
		if (spec === "global") {
			throw new Error(
				"dokploy-traefik Swarm global mode is not supported for ACME pruning",
			);
		}
		const replicas = Math.max(1, Number.parseInt(spec, 10) || 1);
		return await runWithRestore(
			async () => {
				await runHost("docker service scale dokploy-traefik=0", serverId);
				await waitForTraefikState(serverId, false);
			},
			fn,
			async () => {
				await runHost(
					`docker service scale dokploy-traefik=${replicas}`,
					serverId,
				);
				await waitForTraefikState(serverId, true);
				await reconnectServicesToTraefik(serverId);
			},
		);
	}
	if (resourceType === "standalone") {
		return await runWithRestore(
			async () => {
				await runHost("docker stop dokploy-traefik", serverId);
			},
			fn,
			async () => {
				await runHost("docker start dokploy-traefik", serverId);
			},
		);
	}
	throw new Error("dokploy-traefik resource type not found");
};

export const pruneTraefikAcme = async (
	options: { serverId?: string; dryRun?: boolean; hosts?: string[] } = {},
): Promise<PruneTraefikAcmeResult> => {
	const { serverId, dryRun = false, hosts } = options;
	const lockKey = serverId
		? await import("../../services/server").then(({ findServerById }) =>
				findServerById(serverId).then(
					(s) => (s.ipAddress ? `host:${s.ipAddress}` : `server:${serverId}`),
					() => `server:${serverId}`,
				),
			)
		: "local";

	return await withHostLock(lockKey, async () => {
		const { MAIN_TRAEFIK_PATH } = serverConstants.paths(Boolean(serverId));
		const rawYml = await readHostFile(
			path.posix.join(MAIN_TRAEFIK_PATH, "traefik.yml"),
			serverId,
		);
		const traefikConfig = rawYml
			? ((parse(rawYml) as MainTraefikConfig | null) ?? null)
			: null;
		const rawDataCmd = `cid=$(docker ps -q --filter "${serverConstants.TRAEFIK_CONTAINER_NAME_FILTER}" --filter "status=running" | head -n 1); [ -n "$cid" ] || { echo "dokploy-traefik container is not running" >&2; exit 1; }; docker exec "$cid" sh -c 'if command -v wget >/dev/null 2>&1; then wget -qO- http://127.0.0.1:8080/api/rawdata; else curl -fsS http://127.0.0.1:8080/api/rawdata; fi'`;
		const { stdout: rawDataOut } = await runHost(rawDataCmd, serverId);
		if (!rawDataOut.trim()) {
			throw new Error("Traefik /api/rawdata returned empty output");
		}
		const activeByResolver = collectActiveAcmeHosts(
			JSON.parse(rawDataOut.trim()) as RawTraefikData,
			traefikConfig,
		);
		const mappings = discoverAcmeStorages(traefikConfig);

		const evaluate = async (
			apply: boolean,
		): Promise<Array<AcmePrunePlan & { sizeBytes: number }>> => {
			const plans: Array<AcmePrunePlan & { sizeBytes: number }> = [];
			for (const mapping of mappings) {
				const rawAcme = await readHostFile(mapping.storagePath, serverId);
				if (!rawAcme?.trim()) continue;
				const plan = planAcmePrune(rawAcme, activeByResolver, {
					storagePath: mapping.storagePath,
					resolvers: mapping.resolvers,
					hosts,
				});
				if (apply && plan.pruned.length > 0) {
					await writeHostAcmeAtomic(
						mapping.storagePath,
						plan.nextJson,
						serverId,
					);
				}
				plans.push({ ...plan, sizeBytes: Buffer.byteLength(rawAcme) });
			}
			return plans;
		};
		const toResult = (
			plans: Array<AcmePrunePlan & { sizeBytes: number }>,
			restarted: boolean,
		): PruneTraefikAcmeResult => ({
			dryRun,
			restarted,
			scheduled: false,
			total: plans.reduce((sum, p) => sum + p.total, 0),
			kept: plans.reduce((sum, p) => sum + p.kept, 0),
			pruned: plans.flatMap((p) => p.pruned),
			storages: plans.map(
				({ storagePath, sizeBytes, total, kept, pruned }) => ({
					storagePath,
					sizeBytes,
					total,
					kept,
					pruned,
				}),
			),
		});

		const initialPlans = await evaluate(false);
		if (dryRun || initialPlans.every((p) => p.pruned.length === 0)) {
			return toResult(initialPlans, false);
		}
		// Re-read acme.json after stopping Traefik so renewals flushed during shutdown are kept.
		return toResult(
			await withTraefikStopped(serverId, () => evaluate(true)),
			true,
		);
	});
};

type AcmeCertificate = { domain: { main: string; sans?: string[] | null } };

type AcmeStore = {
	letsencrypt?: { Certificates?: AcmeCertificate[] | null };
};

const certificateNames = (cert: AcmeCertificate) =>
	[cert.domain.main, ...(cert.domain.sans ?? [])].map((name) =>
		name.toLowerCase(),
	);

export const acmeFilePath = (serverId?: string | null) =>
	path.join(
		serverConstants.paths(!!serverId).DYNAMIC_TRAEFIK_PATH,
		"acme.json",
	);

export const readAcmeFile = async (serverId?: string | null) => {
	const file = acmeFilePath(serverId);
	if (serverId) {
		const { stdout } = await execProcess.execAsyncRemote(
			serverId,
			`cat ${quote([file])} 2>/dev/null || true`,
		);
		return stdout;
	}
	return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
};

export const writeAcmeFile = async (
	content: string,
	serverId?: string | null,
	file = acmeFilePath(serverId),
) => {
	const tmp = `${file}.tmp`;
	if (serverId) {
		await execProcess.execAsyncRemote(
			serverId,
			`cat > ${quote([tmp])} && chmod 600 ${quote([tmp])} && mv ${quote([tmp])} ${quote([file])}`,
			undefined,
			content,
		);
		return;
	}
	fs.writeFileSync(tmp, content);
	fs.chmodSync(tmp, 0o600);
	fs.renameSync(tmp, file);
};

const parseAcmeStore = (raw: string): AcmeStore | null => {
	if (!raw.trim()) return null;
	try {
		return JSON.parse(raw);
	} catch {
		return null;
	}
};

export const getLetsEncryptCertificates = (raw: string) =>
	(parseAcmeStore(raw)?.letsencrypt?.Certificates ?? []).map(certificateNames);

export const withoutLetsEncryptHosts = (raw: string, hosts: string[]) => {
	const store = parseAcmeStore(raw);
	const certificates = store?.letsencrypt?.Certificates;
	if (!store?.letsencrypt || !certificates) return null;
	const drop = new Set(hosts);
	const kept = certificates.filter(
		(cert) => !certificateNames(cert).every((name) => drop.has(name)),
	);
	if (kept.length === certificates.length) return null;
	store.letsencrypt.Certificates = kept;
	return JSON.stringify(store, null, 2);
};
