import { createServer, connect, type Server, type Socket } from "node:net";

/** Stands between the app and Postgres, to take the database away and bring it back. */
export async function openProxy(databaseUrl: string) {
  const url = new URL(databaseUrl);
  const target = { host: url.hostname, port: Number(url.port || 5432) };
  const sockets = new Set<Socket>();
  let server: Server;
  let port = 0;
  const proxy = {
    url: "",
    /** Break the connection instead of passing on the next answer that has this in it. */
    loseAnswer: null as string | null,
    /** Break the connection in the middle of the next long answer. */
    cutLongAnswer: false,
    /** Keep every connection open but pass nothing on. Those opened meanwhile stay dead. */
    silent: false,
    async up() {
      server = createServer((client) => {
        const upstream = connect(target);
        const close = () => (client.destroy(), upstream.destroy());
        for (const s of [client, upstream]) {
          sockets.add(s);
          s.on("error", close).on("close", () => (close(), sockets.delete(s)));
        }
        let dead = false;
        client.on("data", (d) => {
          if (!(dead ||= proxy.silent)) upstream.write(d);
        });
        upstream.on("data", (d) => {
          if (dead ||= proxy.silent) return;
          if (proxy.loseAnswer && d.includes(proxy.loseAnswer)) {
            proxy.loseAnswer = null;
            close();
          } else if (proxy.cutLongAnswer && d.length > 16_384) {
            proxy.cutLongAnswer = false;
            dead = true;
            client.end(d.subarray(0, d.length / 2), close);
          } else client.write(d);
        });
      });
      await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
      port = (server.address() as { port: number }).port;
    },
    /** Break every connection, wherever it is in an answer. New ones work. */
    cut() {
      for (const s of sockets) s.destroy();
    },
    async down() {
      const closed = new Promise((resolve) => server.close(resolve));
      proxy.cut();
      await closed;
    },
  };
  await proxy.up();
  url.hostname = "127.0.0.1";
  url.port = String(port);
  proxy.url = url.href;
  return proxy;
}
