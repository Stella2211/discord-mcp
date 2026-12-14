import { createApp } from "./app";

// Bun.serve は単一ホストにしかバインドできない。運用では WAKE_API_HOST に
// Tailscale IP を指定するが、そのままだと 127.0.0.1 で待ち受けず、同一ホスト上の
// 通知スクリプトから POST /notify に接続できない。そのため、待ち受けホストが
// 特定 IP の場合は 127.0.0.1 にも同時に待ち受ける（unit は1つで済む）。
// 127.0.0.1 の場合は元から単一でよい。0.0.0.0 は全アドレスへの待ち受けになり、
// 意図しない公開や（二重に serve した場合の）ポート競合の原因になるため、
// 対応せずエラーにする。
// どちらの待ち受けも同じアプリ（同じ状態ストア）を共有し、POST /notify の
// localhost 判定は接続元アドレスで行うため、Tailscale 側から書き込みはできない。
export function listenHosts(host: string): string[] {
  if (host === "0.0.0.0") {
    throw new Error(
      "WAKE_API_HOST に 0.0.0.0 は指定できません。127.0.0.1 か特定の IP アドレスを指定してください",
    );
  }
  if (host === "127.0.0.1") return [host];
  return [host, "127.0.0.1"];
}

export function startWakeApi(opts: { host: string; port: number; statePath: string }) {
  const app = createApp({ statePath: opts.statePath });
  return listenHosts(opts.host).map((hostname) =>
    Bun.serve({ hostname, port: opts.port, fetch: app.fetch }),
  );
}
