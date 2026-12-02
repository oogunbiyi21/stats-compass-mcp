// The checker's engine: Python (Pyodide) in a Web Worker, so the page stays
// responsive while it loads. The page starts it as soon as it opens.
//
// Everything is fetched here, at load: Pyodide and its packages from jsdelivr
// (pinned), stats-compass-core and joblib from this site (/assets/wheels/,
// pinned), and the glue (checker.py). After "ready", nothing is fetched: the
// visitor's file arrives by postMessage and never leaves the browser.

const PYODIDE = "https://cdn.jsdelivr.net/pyodide/v0.29.5/full/";
const WHEELS = [
  // core 0.1.47 needs joblib >=1.5.2; Pyodide 0.29.5 bundles 1.4.2.
  "/assets/wheels/joblib-1.6.0-py3-none-any.whl",
  "/assets/wheels/stats_compass_core-0.1.47-py3-none-any.whl",
];
// No scipy: core 0.1.47 measures a promotion without it, which halves the download.
const PACKAGES = ["numpy", "pandas", "pydantic", "micropip"];
// Approximate download sizes in MB, for the progress line (measured 1 Nov 2026).
const SIZES = { python: 5.4, numpy: 2.8, pandas: 5.0, pydantic: 1.9, micropip: 0.1, core: 0.8 };
const TOTAL = Object.values(SIZES).reduce((a, b) => a + b, 0);

importScripts(PYODIDE + "pyodide.js");

let loaded = 0;
const progress = (stage) => postMessage({ type: "progress", loadedMb: Math.round(loaded), totalMb: Math.round(TOTAL), stage });

const ready = (async () => {
  progress("Python");
  const pyodide = await loadPyodide({ indexURL: PYODIDE });
  loaded += SIZES.python;
  progress("libraries");
  const seen = new Set();
  await pyodide.loadPackage(PACKAGES, {
    messageCallback: (msg) => {
      // "Loaded numpy, pandas": count each package once, as it finishes.
      const m = /^Loaded (.+)$/.exec(msg);
      if (!m) return;
      for (const name of m[1].split(",").map((s) => s.trim())) {
        if (SIZES[name] && !seen.has(name)) {
          seen.add(name);
          loaded += SIZES[name];
          progress("libraries");
        }
      }
    },
  });
  const micropip = pyodide.pyimport("micropip");
  for (const wheel of WHEELS) {
    // deps=False: every dependency is already loaded, so nothing goes to PyPI.
    await micropip.install.callKwargs(self.location.origin + wheel, { deps: false });
  }
  loaded += SIZES.core;
  progress("checker");
  const glue = await (await fetch("/assets/checker/checker.py")).text();
  pyodide.FS.writeFile("/home/pyodide/checker.py", glue);
  await pyodide.runPythonAsync("import sys; sys.path.insert(0, '/home/pyodide'); import checker");
  postMessage({ type: "ready" });
  return pyodide;
})().catch((err) => {
  console.error("The calculator couldn't load:", err);
  postMessage({ type: "error", message: "The calculator couldn't load. Check your connection, then try again." });
  throw err;
});

// One job at a time: a check and a search for other sales share Python's globals.
let queue = ready.catch(() => {});
onmessage = (event) => {
  const job = { find, discount }[event.data.type] || check;
  queue = queue.then(() => job(event.data));
};

// A chosen report, read at once: the sales its discounts show, to offer on the page, or why
// it can't be used, with the glue's code for it (a fixed set, which the page counts).
async function find({ csv, today }) {
  try {
    const pyodide = await ready;
    pyodide.globals.set("_csv", csv);
    pyodide.globals.set("_today", today);
    const json = await pyodide.runPythonAsync(`
import json
try:
    _out = {"report": checker.report(_csv, _today)}
except checker.ReportError as _e:
    _out = {"error": str(_e), "code": _e.code}
json.dumps(_out)
`);
    const out = JSON.parse(json);
    if (out.error) postMessage({ type: "file-error", message: out.error, code: out.code });
    else postMessage({ type: "found", sales: out.report.sales, ends: out.report.ends });
  } catch (err) {
    console.error("The report couldn't be read:", err);
    postMessage({ type: "file-error", message: "This file couldn't be read. Export the report again, then choose it here.", code: "other" });
  }
}

// Whether the report shows a discount for the chosen dates, for the price-cut hint.
async function discount({ csv, start, end, today }) {
  try {
    const pyodide = await ready;
    pyodide.globals.set("_csv", csv);
    pyodide.globals.set("_dates", pyodide.toPy([start, end, today]));
    const json = await pyodide.runPythonAsync("import json\n_d = _dates.to_py() if hasattr(_dates, 'to_py') else _dates\njson.dumps(checker.sale_discount(_csv, *_d))");
    postMessage({ type: "discount", start, end, ...JSON.parse(json) });
  } catch {
    postMessage({ type: "discount", start, end, found: true });
  }
}

// JavaScript's null reaches Python as JsNull, not None, so empty values go as undefined (None).
const given = (value) => (value === null || value === "" ? undefined : value);

async function check({ csv, start, end, margin, currency, name, today, others, ads, cut }) {
  try {
    const pyodide = await ready;
    pyodide.globals.set("_csv", csv);
    pyodide.globals.set("_args", pyodide.toPy({
      start, end, currency, today, others, margin: given(margin), name: given(name), ads: given(ads), cut: given(cut),
    }));
    const json = await pyodide.runPythonAsync(`
import json
_a = _args.to_py() if hasattr(_args, "to_py") else _args
json.dumps(checker.analyse(_csv, _a["start"], _a["end"], _a["margin"], _a["currency"], _a["name"] or None, _a["today"], _a["others"], _a["ads"], _a["cut"]), default=str)
`);
    postMessage({ type: "result", data: JSON.parse(json) });
  } catch (err) {
    // The glue's ValueErrors are written for the merchant: show the sentence. Anything else is a
    // fault, not something they can fix: say so plainly, and keep the details for the console.
    const text = String(err && err.message || err);
    const last = text.trim().split("\n").pop();
    if (/^ValueError: /.test(last)) {
      postMessage({ type: "error", message: last.replace(/^ValueError: /, "") });
    } else {
      console.error("The check failed:", text);
      postMessage({ type: "error", message: "Something went wrong while checking this file." });
    }
  }
}
