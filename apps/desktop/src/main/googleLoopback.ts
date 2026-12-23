// Google login finishes in the system browser. The account server then redirects that browser to this
// one-shot listener, so only the device showing the browser can claim the session.
import { createServer } from "node:http";
import { once } from "node:events";
import type { AddressInfo } from "node:net";

const proofPattern = /^[A-Za-z0-9_-]{43}$/;
const PAGE = `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>Starweave Studio</title>
<body style="font:16px/1.7 system-ui,sans-serif;max-width:560px;margin:auto;padding:48px 24px"><h1>已完成 Google 验证</h1><p>可以关闭此页面，回到工作室继续。</p></body></html>`;

export async function listenForGoogleProof() {
  let expected = "", proof = "";
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const value = url.searchParams.get("proof") ?? "";
    // Ignore requests of other pages or programs. They cannot know the challenge.
    const ok = req.method === "GET" && url.pathname === "/google" && !!expected &&
      url.searchParams.get("challenge") === expected && proofPattern.test(value);
    if (ok) proof = value;
    res.writeHead(ok ? 200 : 404, {
      "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
      Connection: "close",
    });
    res.end(ok ? PAGE : "");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    port: (server.address() as AddressInfo).port,
    expect(challenge: string) { expected = challenge; },
    /** Empty until the browser has come back. */
    proof: () => proof,
    close() { server.close(); },
  };
}
