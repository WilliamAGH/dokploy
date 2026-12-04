# Traefik ACME certificate maintenance

Dokploy never prunes `acme.json` on its own: there is no cron job, and deleting
an application, compose service, domain, or preview deployment does not start
one. Orphaned certificates only cost disk space and a longer `acme.json`
read at Traefik start, so they are cleaned by an explicit operator action.

## Watch the store (read-only)

`GET /api/settings.traefikAcmeStatus` (optional `serverId` query parameter)
returns the certificate count, the orphan count (certificates whose hosts no
router uses), and the size of `acme.json` in bytes, in total and per storage
file. It never stops or restarts Traefik and returns no hostnames, so it is safe
to poll from monitoring.

Suggested alerts: `orphanCount` above 50, or `sizeBytes` above 5 MB.

The local store is shared by every organization, so the local form needs an API
key owned by the installation owner (the owner of the oldest organization).
With `serverId`, any administrator of the organization that owns that server
may call it.

## Clean the store (explicit action)

1. Preview: `POST /api/settings.pruneTraefikAcme` with `{}`. Without `dryRun`,
   the route only previews and lists the orphans in `pruned`.
2. Apply: send the same body with `"dryRun": false` (optionally `hosts` to limit
   the prune). Traefik holds `acme.json` in memory, so applying stops Traefik
   for a few seconds, rewrites the file, and starts it again. The local apply
   returns `scheduled: true, restarted: false` because the control-plane
   Traefik stops after the response is sent.
3. Do it in a quiet window, one call at a time: a second `dryRun: false` call
   recomputes the orphans and can stop ingress again.
