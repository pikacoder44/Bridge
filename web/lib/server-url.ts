export function websocketUrl(path: "/ws"): string {
  const configured = process.env.NEXT_PUBLIC_BRIDGE_SERVER_URL;
  if (!configured) {
    const scheme = location.protocol === "https:" ? "wss:" : "ws:";
    return `${scheme}//${location.host}${path}`;
  }
  const endpoint = new URL(configured);
  endpoint.protocol = endpoint.protocol === "https:" ? "wss:" : "ws:";
  endpoint.pathname = path;
  endpoint.search = "";
  endpoint.hash = "";
  return endpoint.toString();
}
