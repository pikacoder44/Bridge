# Bridge

Send files straight from one browser to another. Pair up to six devices with a code or QR, send files, text and links,
accept them on the other side. Files travel over an encrypted WebRTC channel; the server only
introduces the devices.

## Run it

You need Node.js 22 or newer, pnpm, and Rust stable through [rustup](https://rustup.rs).

```sh
pnpm run setup  # frontend packages and the test browser
pnpm dev        # http://localhost:3000
pnpm dev:lan    # also reachable from phones and computers on your network
pnpm dev:https  # the same over HTTPS, needs Docker; see deploy/README.md
```

`pnpm dev` works without any configuration, account or key. See
[docs/TESTING.md](docs/TESTING.md) for tests, the TURN relay and deployment.

## Documentation

- [Product](docs/PRODUCT_SPEC.md): what Bridge does and does not do
- [Architecture](docs/ARCHITECTURE.md) and [contracts](docs/API_CONTRACTS.md)
- [Deployment](docs/PRODUCTION_DEPLOYMENT.md): Vercel and Cloudflare, without cost
- [Security](docs/SECURITY.md) and [privacy](docs/PRIVACY.md)
- [Roadmap](docs/ROADMAP.md)
