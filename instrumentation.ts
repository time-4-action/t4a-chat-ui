export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { errorLine, migrate, startUpkeep } = await import("./lib/db");
    try {
      await migrate();
      startUpkeep();
    } catch (err) {
      // Next only logs an error thrown here and keeps a server that answers
      // nothing but 500. Stop instead: Docker starts it again, and a deploy
      // that can't reach its database rolls back. Only a line in the log: the
      // error itself can hold the connection string.
      console.error("[db] migrations failed, stopping:", errorLine(err));
      process.exit(1);
    }
  }
}
