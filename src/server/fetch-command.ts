import type { BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";
import { PacketWriter } from "../transport/pktline.js";
import { PackRequest } from "./pack-request.js";
import type { Request } from "./serve.js";

/** The `fetch` command of protocol 2. */
export async function fetchCommand(r: Request): Promise<void> {
  const req = new PackRequest(r.view, r.settings, r.wire, r.trace);
  req.sections = true;
  req.band = 65520;
  req.promisors = r.promisors;
  let done = false;
  let waitForDone = false;
  let refsWanted = false;
  for await (const a of r.args) {
    if (a === "done") done = true;
    else if (a === "wait-for-done") waitForDone = true;
    else if (!takeArgument(req, a)) throw fatal(`unexpected line: '${a}'`);
    if (a.startsWith("want-ref ")) refsWanted = true;
  }
  note(req);
  if (!req.wants.size && !(waitForDone && req.haves)) return;
  const end = (): void => r.wire.write(new PacketWriter(r.trace).flush().take());

  if (!done && req.haves) {
    const ready = !waitForDone && req.satisfied();
    const acks = [...req.common].map((o) => `ACK ${o}`);
    req.section("acknowledgments", [...(acks.length ? acks : ["NAK"]), ...(ready ? ["ready"] : [])]);
    if (!ready) return end();
    req.delimit();
  }
  if (req.deepens || req.clientShallow.size || r.repo.shallow.size) {
    req.section("shallow-info");
    req.bare(req.shallowLines(true));
    req.delimit();
  }
  if (refsWanted) {
    req.section("wanted-refs", [...req.wantedRefs].map(([name, oid]) => `${oid} ${name}`));
    req.delimit();
  }
  await req.sendPack();
}

function takeArgument(req: PackRequest, a: BStr): boolean {
  const { settings } = req;
  switch (a) {
    case "thin-pack": return (req.thin = true);
    case "ofs-delta": return (req.ofsDelta = true);
    case "no-progress": return (req.noProgress = true);
    case "include-tag": return (req.includeTag = true);
    case "deepen-relative": return (req.relative = true);
    case "sideband-all": return settings.allowSidebandAll && (req.sidebandAll = true);
  }
  const sp = a.indexOf(" ");
  const value = a.slice(sp + 1);
  switch (sp < 0 ? "" : a.slice(0, sp)) {
    case "want": {
      const oid = req.oid(value);
      if (!oid) throw req.fail(`protocol error, expected to get oid, not '${a}'`);
      req.want(oid);
      return true;
    }
    case "have": {
      const oid = req.oid(value);
      if (!oid) throw req.fail(`expected SHA1 object, got '${value}'`);
      req.have(oid);
      return true;
    }
    case "want-ref": {
      if (!settings.allowRefInWant) return false;
      const { view } = req;
      const oid = view.hidden(value, view.base + value) ? null : req.repo.refs.oid(view.base + value);
      if (!oid) throw req.refuse(`unknown ref ${value}`);
      if (req.wantedRefs.has(value)) throw req.refuse(`duplicate want-ref ${value}`);
      req.wantedRefs.set(value, oid);
      req.wants.add(oid);
      return true;
    }
    case "filter":
      if (!settings.allowFilter) return false;
      req.setFilter(value);
      return true;
    case "packfile-uris":
      if (!settings.packUris) return false;
      req.uriProtocols = value.split(",").filter((p) => p !== "");
      return true;
  }
  return req.take(a);
}

function note(req: PackRequest): void {
  const f = req.filter;
  req.repo.ctx.trace.dataJson("upload-pack", "fetch-info", {
    haves: req.common.size,
    wants: req.wants.size,
    "want-refs": req.wantedRefs.size,
    depth: req.depth,
    shallows: req.clientShallow.size,
    "deepen-since": req.limits.since,
    "deepen-not": req.limits.not,
    "deepen-relative": req.relative,
    filter: f === null ? null : f.kind === "sparse" ? "sparse:oid" : f.kind === "type" ? "object:type" : f.kind,
  });
}
