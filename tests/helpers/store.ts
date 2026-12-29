import mongoose from "mongoose";

export interface Limit {
  limitUsd: number;
  period: string;
  currentSpendUsd: number;
  periodStart: Date;
}

// Reads and writes the store behind the app's back, for test setup and checks.
export async function openStore() {
  process.env.MONGODB_URI = `mongodb://127.0.0.1:57461/chat_test_${process.pid}_${Date.now()}`;
  const { connectDB } = await import("@/lib/mongodb");
  await connectDB();
  const db = mongoose.connection.db!;
  return {
    async setLimit(userId: string, l: Limit) {
      await db.collection("userlimits").replaceOne({ userId }, { userId, ...l, updatedAt: new Date() }, { upsert: true });
    },
    async getLimit(userId: string): Promise<Limit | null> {
      return (await db.collection("userlimits").findOne({ userId })) as unknown as Limit | null;
    },
    async getGmail(userId: string) {
      return (await db.collection("usergmails").findOne({ userId })) as Record<string, unknown> | null;
    },
    async close() {
      await db.dropDatabase();
      await mongoose.disconnect();
    },
  };
}
