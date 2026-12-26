// bun hold-database.ts <file> <journal mode> <sql>: opens the database, runs the
// statement, prints "ready" and keeps the connection until it is killed.
import { Database } from "bun:sqlite";

const [file, journal, sql] = process.argv.slice(2) as [string, string, string];
const db = new Database(file);
db.run(`PRAGMA journal_mode=${journal}`);
db.run("CREATE TABLE IF NOT EXISTS ItemTable (key TEXT, value TEXT)");
db.query("SELECT * FROM ItemTable").all();
db.run(sql);
console.log("ready");
// The timer uses `db`: a collected connection is closed and drops its locks.
setInterval(() => db.inTransaction, 1000);
