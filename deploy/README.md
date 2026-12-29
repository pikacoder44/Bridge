# Local HTTPS and TURN over TLS

## HTTPS on your machine and network

Needs Docker. Uses the official `caddy:2` image.

    pnpm dev:https            # development
    pnpm build && pnpm start:https

Open `https://localhost:8443` or one of the printed LAN addresses (`BRIDGE_HTTPS_PORT` changes the
port). Caddy ends TLS with its own certificate authority, sends `/ws` and `/health` to the Rust
server and everything else to Next, and replaces `X-Forwarded-For`, so rate limits apply per
device. Next and Rust listen on loopback only. The system trust store is not changed. This is for
your own network; do not expose it to the internet.

The certificate is self-signed, so every browser warns. Accepting is safe only if you typed the
address yourself on a network you trust.

**iPhone and iPad: not tested.** Safari may show the page after you accept the warning and still
refuse the secure WebSocket, leaving Bridge unable to reach its server. Installing Caddy's root
certificate on the device and trusting it (Settings, General, About, Certificate Trust Settings) is
the usual remedy; it lets that certificate authority vouch for any site, so remove it afterwards.
The certificate can be copied out while Caddy runs:

    docker cp "$(docker ps -qf name=bridge-caddy)":/data/caddy/pki/authorities/local/root.crt .

The authority and its private key live in the Docker volume `bridge-caddy-data`. Delete the volume
to discard them.

## TURN over TLS

Off by default. Set in `.env`:

    BRIDGE_TURN_TLS=--tls-listening-port=5349
    BRIDGE_TURN_CERT=/path/to/fullchain.pem
    BRIDGE_TURN_KEY=/path/to/privkey.pem

and add `turns:your.host:5349?transport=tcp` to `BRIDGE_TURN_URLS`. The certificate must be one
browsers already trust, for the host name in that URL; they give no chance to accept a self-signed
one. The key must be readable by the container's unprivileged user (`nobody`). Restart Coturn after
renewing the certificate.
