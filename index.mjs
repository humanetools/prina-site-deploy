/**
 * Prina site deploy — the two ends of a site build in GitHub Actions.
 *
 *   start   asks GitHub for this run's identity token, shows it to Prina Cloud, and gets back: the deployment
 *           id, the commit to build, the values the build reads (PRINA_URL, PRINA_WORKSPACE, …) and where to
 *           upload the result. The values are exported to the following steps.
 *   finish  packs the build output, uploads it, and tells Prina how the build went. Prina checks the output
 *           and puts it on a preview address.
 *
 * Nothing here is secret: the identity token is minted per run by GitHub (permissions: id-token: write) and
 * says which repository, commit and branch this run belongs to. No dependencies — Node's own modules only.
 */
import { appendFileSync, existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, posix, relative, sep } from "node:path";
import { gzipSync } from "node:zlib";

const AUDIENCE = "prina-cloud-sites";
const env = process.env;
const api = (env.PRINA_API || "https://cloud.prina.app").replace(/\/+$/, "");

const fail = (message) => {
  console.error(`::error::${message}`);
  process.exit(1);
};
const output = (name, value) => appendFileSync(env.GITHUB_OUTPUT, `${name}=${value}\n`);
const exportEnv = (name, value) => appendFileSync(env.GITHUB_ENV, `${name}<<__PRINA__\n${value}\n__PRINA__\n`);

async function identityToken() {
  if (!env.ACTIONS_ID_TOKEN_REQUEST_URL || !env.ACTIONS_ID_TOKEN_REQUEST_TOKEN) {
    fail("This job cannot ask GitHub for an identity token. Add `permissions: { id-token: write, contents: read }` to the workflow.");
  }
  const res = await fetch(`${env.ACTIONS_ID_TOKEN_REQUEST_URL}&audience=${encodeURIComponent(AUDIENCE)}`, {
    headers: { authorization: `Bearer ${env.ACTIONS_ID_TOKEN_REQUEST_TOKEN}` },
  });
  if (!res.ok) fail(`GitHub did not issue an identity token (${res.status})`);
  return (await res.json()).value;
}

async function call(path, body) {
  const res = await fetch(`${api}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    // not JSON — reported below
  }
  if (!res.ok) fail(`Prina Cloud answered ${res.status}: ${json?.error?.message ?? text.slice(0, 300)}`);
  return json;
}

/** A tar archive of plain files (ustar; long names through a pax header) */
export function tar(files) {
  const blocks = [];
  const header = (name, size, type) => {
    const h = Buffer.alloc(512);
    h.write(name, 0, 100, "utf8");
    h.write("0000644\0", 100, 8, "ascii");
    h.write("0000000\0", 108, 8, "ascii");
    h.write("0000000\0", 116, 8, "ascii");
    h.write(size.toString(8).padStart(11, "0") + "\0", 124, 12, "ascii");
    h.write("00000000000\0", 136, 12, "ascii");
    h.write("        ", 148, 8, "ascii");
    h.write(type, 156, 1, "ascii");
    h.write("ustar\0", 257, 6, "ascii");
    h.write("00", 263, 2, "ascii");
    let sum = 0;
    for (const b of h) sum += b;
    h.write(sum.toString(8).padStart(6, "0") + "\0 ", 148, 8, "ascii");
    return h;
  };
  const pad = (n) => Buffer.alloc((512 - (n % 512)) % 512);
  for (const [name, content] of files) {
    if (Buffer.byteLength(name, "utf8") > 100) {
      // pax extended header: "<length> path=<name>\n", where <length> counts itself
      let record = ` path=${name}\n`;
      let len = Buffer.byteLength(record, "utf8");
      len += String(len + String(len).length).length;
      record = `${len}${record}`;
      const pax = Buffer.from(record, "utf8");
      blocks.push(header("pax", pax.length, "x"), pax, pad(pax.length));
    }
    const short = Buffer.byteLength(name, "utf8") > 100 ? name.slice(-80).replace(/^[^/]*\//, "") || "file" : name;
    blocks.push(header(short, content.length, "0"), content, pad(content.length));
  }
  blocks.push(Buffer.alloc(1024));
  return Buffer.concat(blocks);
}

function walk(dir, prefix) {
  const out = [];
  const visit = (d) => {
    for (const name of readdirSync(d)) {
      const full = join(d, name);
      const st = statSync(full);
      if (st.isDirectory()) visit(full);
      else if (st.isFile()) out.push([posix.join(prefix, relative(dir, full).split(sep).join("/")), readFileSync(full)]);
    }
  };
  visit(dir);
  return out;
}

/** The bundle Prina expects: manifest.json, assets/** (the site's files) and, for a next site, worker/** */
export function pack(kind, outputDir, workerDir) {
  if (!existsSync(outputDir)) fail(`The build output folder "${outputDir}" does not exist — did the build write somewhere else? (input: output)`);
  const files = [["manifest.json", Buffer.from(JSON.stringify({ version: 1, kind }))], ...walk(outputDir, "assets")];
  if (kind === "next") {
    if (!workerDir || !existsSync(join(workerDir, "index.js"))) fail(`A next site needs the bundled server code: "${workerDir || "(input: worker)"}/index.js" was not found`);
    files.push(...walk(workerDir, "worker"));
  }
  return gzipSync(tar(files));
}

async function start() {
  const token = await identityToken();
  const r = await call("/v1/cloud/sites/builds", { token, ...(env.PRINA_DEPLOYMENT ? { deploymentId: env.PRINA_DEPLOYMENT } : {}) });
  output("deployment", r.deploymentId);
  output("commit", r.commit);
  output("kind", r.kind);
  for (const [k, v] of Object.entries(r.env ?? {})) exportEnv(k, String(v));
  exportEnv("PRINA_SITE_KIND", r.kind);
  // the upload address is signed — keep it out of the run's log (the runner prints the job's environment)
  console.log(`::add-mask::${r.upload.url}`);
  exportEnv("PRINA_UPLOAD_URL", r.upload.url);
  console.log(`Prina deployment ${r.deploymentId} — building ${r.commit.slice(0, 7)} as a ${r.kind} site`);
}

async function finish() {
  const deploymentId = env.PRINA_DEPLOYMENT;
  if (!deploymentId) fail("finish needs the deployment id from the start step (input: deployment)");
  let ok = env.PRINA_STATUS === "success";
  let logTail;
  if (!ok && env.PRINA_LOG && existsSync(env.PRINA_LOG)) logTail = readFileSync(env.PRINA_LOG, "utf8").slice(-8000);
  let uploadError = null;
  if (ok) {
    const body = pack(env.PRINA_SITE_KIND, env.PRINA_OUTPUT || "dist", env.PRINA_WORKER);
    // the upload can fail on the network (storage unreachable from the runner) — retry a few times, and if it
    // still fails, tell Prina the build failed so the deployment does not hang in "uploading"
    for (let attempt = 1; attempt <= 4; attempt++) {
      try {
        const put = await fetch(env.PRINA_UPLOAD_URL, { method: "PUT", body });
        if (put.ok) { uploadError = null; console.log(`Uploaded ${(body.length / 1024).toFixed(0)} KB`); break; }
        uploadError = `the storage answered ${put.status}`;
      } catch (err) {
        uploadError = err?.cause?.code ?? err?.message ?? String(err);
      }
      if (attempt < 4) { console.log(`Upload failed (${uploadError}) — retrying`); await new Promise((r) => setTimeout(r, attempt * 5000)); }
    }
    if (uploadError) { ok = false; logTail = `The build succeeded but its output could not be uploaded to Prina: ${uploadError}. Retry the build (site_deploy).`; }
  }
  const r = await call(`/v1/cloud/sites/builds/${encodeURIComponent(deploymentId)}/finish`, { token: await identityToken(), ok, ...(logTail ? { logTail } : {}) });
  const d = r.deployment;
  if (d.status === "ready") {
    console.log(`Preview: ${d.previewUrl}${d.live ? "  (now live)" : ""}`);
    appendFileSync(env.GITHUB_STEP_SUMMARY, `### Prina site\n\nPreview: ${d.previewUrl}${d.live ? " — **live**" : ""}\n`);
  } else if (ok) {
    fail(`Prina did not accept the build: ${d.error?.message ?? d.status}`);
  }
  if (uploadError) fail(`The build output could not be uploaded: ${uploadError}`);
}

if (env.PRINA_PHASE === "start") await start();
else if (env.PRINA_PHASE === "finish") await finish();
else if (env.PRINA_PHASE) fail(`phase must be start or finish, not "${env.PRINA_PHASE}"`);
