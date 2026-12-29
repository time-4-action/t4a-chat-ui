export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { migrate } = await import("./lib/db");
    try {
      await migrate();
    } catch (err) {
      // Next only logs an error thrown here and keeps a server that answers
      // nothing but 500. Stop instead: Docker starts it again, and a deploy
      // that can't reach its database rolls back.
      console.error("[db] migrations failed, stopping:", err);
      process.exit(1);
    }
  }
}
