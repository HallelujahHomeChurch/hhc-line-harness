import { readdir, lstat } from "node:fs/promises";
import { controlProof } from "../bootstrap/vehicle-proof.ts";

// Private operator console only. Pipe the receipt directly to the scope verifier.
async function run() {
  const verb = process.argv[2];
  if (!verb || !["start", "read", "clear"].includes(verb)) throw Error();
  const dirs = (await readdir("/tmp")).filter((d) =>
    /^hhc-vehicle-proof-[a-zA-Z0-9]{6}$/.test(d),
  );
  if (dirs.length !== 1) throw Error();
  const dir = "/tmp/" + dirs[0];
  const stat = await lstat(dir);
  if (
    !stat.isDirectory() ||
    stat.uid !== process.getuid?.() ||
    (stat.mode & 0o077) !== 0
  )
    throw Error();
  const result = await controlProof(dir + "/control", verb);
  if (!/^(?:idle|busy|pending|[0-9a-f]{32}|C[0-9a-f]{32})$/.test(result))
    throw Error();
  process.stdout.write("proof=" + result + "\n");
}
run().catch(() => {
  process.stderr.write("proof_unavailable\n");
  process.exitCode = 1;
});
