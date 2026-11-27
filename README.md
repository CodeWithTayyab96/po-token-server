# po-token-server

A YouTube PO token provider server, hosted on Render.

A small Node.js supervisor (`index.js`) starts the `bgutil-pot` Rust
binary (the token server from jim60105/bgutil-ytdlp-pot-provider-rs)
and keeps it alive. The binary is fetched from the official GitHub
release at build time (see `render.yaml`) or on first start if missing.

## Deploy on Render

1. Create a free Web Service on Render from this repo.
2. Render runs the build command (downloads the `bgutil-pot` binary)
   then `npm start`, which runs `node index.js`.
3. The server listens on the port Render gives it (`PORT`, default 4416).

## Endpoints

- `GET /ping` returns the server version and uptime.
- `POST /get_pot` with JSON `{"content_binding": "<video id>"}` returns a
  token for that video: `{"poToken": "...", "contentBinding": "...",
  "expiresAt": "..."}`. With an empty body it returns a token bound to a
  fresh visitor data value.
- `POST /youtubei` forwards an InnerTube player request body to
  `https://www.youtube.com/youtubei/v1/player` and returns YouTube's
  response, so the call goes out from this server's address instead of
  from a blocked datacenter address. DNS is resolved via Cloudflare
  1.1.1.1.

## Notes

- Render's free Web Service spins down after inactivity and takes a
  moment to wake on the next request.
- A token lasts about 6 hours and is bound to the video it was minted
  for, so it has to be refreshed regularly.

## Use

The tayyab-bot-api Worker reads `PO_TOKEN` and `VISITOR_DATA` from its
secrets.
