// Verify the selected kernel can enforce the pinned CLI's tool policy before
// the Adapter submits the case to the model. Check only this empty cell.
import fs from "node:fs";
import net from "node:net";
import { randomUUID } from "node:crypto";
import path from "node:path";
const name = ".rsi-check-" + randomUUID();
const allowed = path.join("/work", name);
fs.writeFileSync(allowed, "", { flag: "wx" });
fs.unlinkSync(allowed);
let denied = false;
try { fs.writeFileSync(path.join("/rsi/home", name), "", { flag: "wx" }); }
catch (error) { denied = ["EACCES", "EPERM", "EROFS"].includes(error.code); }
if (!denied || fs.existsSync("/rsi/home/auth.json")) process.exit(1);
const connection = net.connect(18443, "127.0.0.1");
connection.on("connect", () => { connection.destroy(); process.exitCode = 1; });
connection.on("error", error => { if (!["EACCES", "EPERM"].includes(error.code)) process.exitCode = 1; });
