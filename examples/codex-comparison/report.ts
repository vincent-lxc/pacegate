export type Turn = {
  role: string;
  model: string;
  effort?: string;
  elapsedMs: number;
  ok: boolean;
  reply: string;
  usage?: Record<string, number>;
};

export type Result = {
  name: string;
  status: string;
  elapsedMs: number;
  turns: Turn[];
  events: string[];
  diff: string;
  check: string;
};

export function renderReport(title: string, source: string, results: Result[]): string {
  const escape = (value: string) => value.replace(/[&<>"']/g, (char) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]!);
  const seconds = (ms: number) => (ms / 1000).toFixed(2) + " s";
  const detail = (label: string, value: string) =>
    '<details><summary>' + escape(label) + '</summary><pre>' + escape(value || "None") + '</pre></details>';
  return `<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escape(title)} · PaceGate comparison</title>
<style>
body{font:16px/1.5 system-ui,sans-serif;margin:2rem auto;padding:0 1rem;max-width:72rem;color:#182331;background:#f3f6fa}
main{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:1rem}article{background:white;border:1px solid #ccd6e2;border-radius:.75rem;padding:1rem}
h1,h2,p{margin-top:0}details{border-top:1px solid #ccd6e2;padding:.6rem 0}summary{cursor:pointer}
pre,li,p{white-space:pre-wrap;overflow-wrap:anywhere}@media(max-width:700px){main{grid-template-columns:1fr}}
</style><h1>${escape(title)}</h1><p>${escape(source)}</p><main>
${results.map((result) => {
  const usage = Object.fromEntries(["input_tokens", "cached_input_tokens", "output_tokens"].map((key) => {
    const values = result.turns.flatMap((turn) => turn.usage?.[key] ?? []);
    return [key, values.length && values.length === result.turns.length
      ? values.reduce((sum, value) => sum + value, 0)
      : "Not fully reported"];
  }));
  return `<article><h2>${escape(result.name)}</h2><p><strong>${escape(result.status)}</strong></p>
<p>Total ${seconds(result.elapsedMs)} · Codex calls ${seconds(result.turns.reduce((sum, turn) => sum + turn.elapsedMs, 0))}</p>
${detail("Acceptance check", result.check)}
${detail("Workspace diff", result.diff)}
${detail("Reported usage", JSON.stringify(usage, null, 2))}
${detail("PaceGate events", result.events.join("\n"))}
${result.turns.map((turn, i) => detail(
  `Call ${i + 1} · ${turn.role} · ${turn.model} · ${turn.effort ?? "default effort"} · ${seconds(turn.elapsedMs)}${turn.ok ? "" : " · failed"}`,
  turn.reply,
)).join("")}</article>`;
}).join("")}</main></html>\n`;
}
