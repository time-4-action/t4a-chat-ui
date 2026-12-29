export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    // Schema first: a failed migration stops the server (CI then rolls back).
    const { migrate } = await import("./lib/db");
    await migrate();
  }
}
