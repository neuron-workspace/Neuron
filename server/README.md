# Neuron Server (self-hosted)

A small store for Neuron sync that you run yourself. It never sees plaintext: it keeps
random-looking object names, ciphertext and signed commits, write-once. Node 22 or later,
no dependencies. One data directory is one workspace store.

## Run

```sh
node server/neuron-server.mjs --data /srv/neuron                # http on 127.0.0.1:8787
node server/neuron-server.mjs --data /srv/neuron --host 0.0.0.0 --cert cert.pem --key key.pem
node server/neuron-server.mjs token --data /srv/neuron          # one-time enrolment token
node server/neuron-server.mjs devices --data /srv/neuron        # enrolled device ids
node server/neuron-server.mjs revoke <device id> --data /srv/neuron
```

Keep the data directory outside the code and private to the server's user. Layout:
`objects/` (the store), `server/devices/` (public keys), `server/tokens/` (token hashes).

| Flag | Default | Meaning |
| --- | --- | --- |
| `--data <dir>` | required | Data directory. |
| `--objects <dir>` | `<data>/objects` | Object directory, if it lives on another volume. |
| `--host`, `--port` | `127.0.0.1`, `8787` | Listen address. |
| `--cert`, `--key` | none | PEM files: serve https (TLS 1.2+). Required off loopback. |
| `--behind-proxy <ip>` | off | Plain http off loopback, accepted only from this one proxy address. |
| `--append-only` | off | Refuse every DELETE (mailbox clean-up included). |
| `--max-object-bytes` | 33554432 | Per-object cap, enforced while the body streams. |
| `--quota-bytes`, `--quota-objects` | 10 GiB, 1000000 | Workspace quota. |
| `--rate` | 1200 | Requests per client address per minute. |
| `--token-minutes` | 15 | Lifetime of a new enrolment token. |

**TLS.** Without `--cert/--key` the server listens only on loopback. `--behind-proxy <ip>`
is for a reverse proxy (Caddy, nginx) that terminates TLS and forwards to this server; every
connection from another address is dropped. The proxy must pass the path and the
`X-Neuron-*` headers unchanged and should set `X-Forwarded-For`, which is then used for
rate limits. Do not expose the plain-http port anywhere else.

**Enrolment.** `token` prints a token once (valid 15 minutes, single use). The device sends
`POST /enroll` with `{token, deviceId, publicKey}`; the server checks that the id is derived
from the Ed25519 key. Afterwards every request is signed over
`method\npath\nbody-sha256\ntime\nnonce`; skew over 120 s, a reused nonce or an unknown
device is refused with the same 401.

**API.** `PUT /o/<name>` (create-only: 201, or 409), `GET /o/<name>`, `DELETE /o/<name>`
(mailbox only), `GET /list?prefix=&after=` (pages of 1000, `next`), `GET /events?after=`
(long-poll: returns when a new `log/` object appears, or after 25 s), `GET /health`.

**Docker.** See the comment at the top of `Dockerfile`: read-only root file system, user
`node`, one volume at `/data`, certificates mounted read-only at `/tls`. Mint a token with
`docker run --rm -v neuron-data:/data neuron-server token --data /data`.

**Backup.** Stop the server (or snapshot the volume) and copy the whole data directory.
Objects are never rewritten, so an incremental copy of `objects/` is safe while it runs.
Restoring an older copy rolls the store back; devices will notice missing commits.

## Threat model

1. The server holds only ciphertext; names, sizes, timing and device count are visible to it.
2. A malicious or broken server can withhold, delete or roll back data; it cannot forge commits.
3. Clients verify every commit's signature, so a server can deny service but not alter files.
4. A stolen enrolment token lets one device enrol until it expires or is used; keep it secret.
5. A stolen device key gives that device's access until `revoke`; it still cannot decrypt without workspace keys.
6. `--append-only` stops a compromised device or key from deleting objects (mailbox included).
7. Off loopback, traffic must be TLS (here or at a named proxy); clients pin the SPKI if asked.
8. Plain http behind a proxy trusts that proxy and the network between them.
9. Logs hold no tokens, signatures, bodies or stack traces; access patterns are still observable.
10. An admin with the data directory can enrol devices and read metadata; protect it and backups.
