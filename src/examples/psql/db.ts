import { drizzle } from "drizzle-orm/node-postgres";

export const db: ReturnType<typeof drizzle> = drizzle({
  connection:
    "postgresql://staystate:staystate_password@localhost:5432/staystate",
});
