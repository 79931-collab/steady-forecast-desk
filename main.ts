// Grader entrypoint: copy the bind receipt to /output/PREDICTED.json.
import { copyFileSync, existsSync, mkdirSync } from "node:fs";
mkdirSync("/output", { recursive: true });
if (existsSync("PREDICTED.json")) {
  copyFileSync("PREDICTED.json", "/output/PREDICTED.json");
  console.log("PREDICTED.json copied to /output");
} else {
  console.log("no PREDICTED.json in repository root");
}
