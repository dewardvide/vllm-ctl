# vllm·ctl

A local control plane for [vLLM](https://github.com/vllm-project/vllm) on a
single workstation. Manage models, run them with full control over every engine
option, watch the machine in real time, and measure what your GPU can actually
serve.

Four things it does:

1. **Models** — search Hugging Face, download with live progress, see what's on
   disk, delete what isn't earning its space, and check whether a model will
   fit in your VRAM *before* you try to run it.
2. **Deployments** — start and stop vLLM servers with every one of its options
   exposed (274 on vLLM 0.26), a live command preview, and a guard rail that
   stops you launching something that won't fit. Each running deployment has a
   chat panel for talking to it directly, with time-to-first-token and tokens
   per second reported for every reply.
3. **Telemetry** — GPU utilisation, VRAM, power, temperature and clocks at 1 Hz,
   alongside per-deployment engine metrics: tokens/sec, TTFT, inter-token
   latency, queue depth, KV cache pressure.
4. **Benchmarks** — [GuideLLM](https://github.com/vllm-project/guidellm) runs
   driven from the UI, with results parsed into charts and the GPU's own
   telemetry overlaid on the run timeline.

![The overview screen under load: GPU gauges across the top, a live deployment
serving 1,368 tokens/sec, and the VRAM headroom rail pinned under the
navigation.](docs/images/07-dashboard-under-load.png)

> **This app has no authentication.** It starts processes and deletes files on
> your machine. It binds to `127.0.0.1` and is meant for one trusted user on one
> workstation. Do not expose it to a network. Deployments bind to `127.0.0.1`
> too, until you change `serveHost` in Settings — which serves your models to
> the network, unauthenticated unless you pass `--api-key`.

---

## Requirements

| | |
|---|---|
| Node | 22 or newer |
| Python | a virtualenv with **vLLM 0.9+** installed (0.26 is what this was built against) |
| GPU | an NVIDIA card with `nvidia-smi` on `PATH` |
| CUDA | a **CUDA toolkit** (`nvcc`), not just the driver. Usually already inside your torch install — see Troubleshooting |
| Optional | `guidellm` for benchmarks, `hf` for downloads (ships with `huggingface_hub`) |

## Install

```bash
npm install
npm run build
npm start          # http://localhost:3333
```

For development: `npm run dev`.

Both commands use port 3333. To select a free port automatically instead, use
`npm start -- --port 0` or `npm run dev -- --port 0`.

### First run

The app auto-detects its environment on first launch and writes
`~/.vllm-admin/settings.json`. It looks for a `vllm` executable in any
`~/*/.venv/bin`, then `~/.local/bin`, then `PATH` — so a `uv` project
environment is usually found without configuration.

Open **Settings** to confirm. It shows the detected vLLM version, the GuideLLM
version, the CUDA toolkit root, whether `nvidia-smi` works, and whether a
Hugging Face token is available. Anything missing is called out with what to do
about it.

![Settings, showing the auto-detected environment.](docs/images/01-settings.png)

To enable benchmarks, install GuideLLM in its **own** environment so it cannot
disturb your vLLM one:

```bash
uv tool install 'guidellm[recommended]'
```

For gated models, either run `hf auth login` or paste a token into Settings.

---

## Using it

### Models

The left side is your Hugging Face cache: every repo, its true on-disk size
(counting shared blobs once), revisions, and a delete button that actually
reclaims disk. The right side searches the Hub.

Click any model to open its detail panel. This is the one that matters on a
24 GB card:

- **Will it fit** — pick a context length from the stops and the panel tells
  you, splitting the answer into weights, KV cache and overhead. Switch the KV
  cache to `fp8_e4m3` and watch the usable context roughly double.
- **Longest context that fits** — computed for your current free VRAM.
- **Deploy this** — carries the model and your chosen context into the
  deployment form.

If a model can't be sized (GGUF builds carry no `config.json`), it says
"cannot verify" rather than guessing.

![The models screen: local cache with true on-disk sizes on the left, Hugging
Face search on the right.](docs/images/02-models.png)

![A model's detail panel, showing the VRAM split into weights, KV cache and
overhead, with the longest context that fits.](docs/images/03-model-fit.png)

### Deployments

**Essentials** are at the top in the order you actually reach for them —
`--max-model-len`, `--gpu-memory-utilization`, `--dtype`, `--quantization`,
`--kv-cache-dtype`, and so on. Below that, every remaining option grouped
exactly as vLLM groups them (`ModelConfig`, `CacheConfig`, `ParallelConfig`,
`CompilationConfig`, …). Search covers names, aliases and help text.

![Searching the option surface for "cache".](docs/images/05-option-search.png)

Three things worth knowing:

- **Unset means unset.** An option you don't touch is not passed at all, so
  vLLM's own default applies. Booleans have three states — unset, enabled,
  disabled — because "unset" and "disabled" are different instructions.
- **The command preview is the command.** It's generated by the same code that
  spawns the process, so it cannot drift from what runs.
- **Import** pastes an existing `vllm serve …` command into the form.

![The deployment form: essentials first, the exact command that will run, and a
live VRAM projection. The hatched segment on the headroom rail is this
deployment's projected footprint.](docs/images/04-deployment-form.png)

Press **start now** to launch, or **save profile** to keep the configuration for
later. While a server loads you'll see its real phase — "loading weights",
"compiling graphs", "capturing cuda graphs" — because a two-minute start should
look like progress, not a hang.

![A deployment a second after launch: status `starting`, the process already
adopted, logs about to stream.](docs/images/06-loading.png)

If the projected VRAM doesn't fit, the start is refused with a specific reason
and, where possible, the context length that *would* fit. You can override it.

Open a running deployment for live logs, engine metrics and a config summary.

![A running deployment: engine metrics with live traces above, streaming vLLM
logs below.](docs/images/08-deployment-detail.png)

#### Talking to it

Between the metrics and the log there's a chat panel, so you can check the thing
actually answers — that the chat template applied, that the output is coherent,
that it feels right at one request. Every reply reports its own
time-to-first-token, tokens per second and token counts, measured in the
browser, and the request shows up in the metrics above and the log below as you
send it.

Sampling parameters sit behind **parameters**: system prompt, temperature,
top-p, max tokens, seed, and a streaming toggle. A field you leave blank is not
sent at all, so the model's own generation config stays in charge — set
temperature to 0 with a seed and the same prompt returns the same text twice,
which is a quick way to prove your settings are reaching the engine.

Requests are proxied through the app rather than sent from the browser, so the
panel works whatever `serveHost` is set to. **Stop** cancels the engine's
request, not just the display. Transcripts are not saved; reloading clears them.

> A deployment started with `--api-key` will reject the panel with a 401 — the
> proxy does not send the key.

### Benchmarks

Pick a live deployment and a load profile. The profiles are described by the
question they answer:

| Profile | Answers |
|---|---|
| **sweep** | Where does throughput stop improving? *(start here)* |
| synchronous | What's the best-case latency with no queueing? |
| concurrent | What happens at exactly N simultaneous streams? |
| throughput | What's the peak this card can do? |
| constant / poisson | What happens at a steady / realistic arrival rate? |

![The benchmark run builder: profiles described by the question they
answer.](docs/images/09-benchmark-form.png)

Results give you a **saturation point** — the load level past which extra
concurrency buys queueing delay rather than tokens — plus throughput and latency
curves, a per-level table, and the GPU's own utilisation, power and temperature
across the run. That last one is the reason to run benchmarks here rather than
from a terminal: if the card was thermal-throttling by the third load level, the
comparison is invalid, and the overlay shows you that.

![Benchmark results: the saturation point, throughput and latency against load,
and the GPU's own telemetry across the run.](docs/images/11-benchmark-results.png)

Only one benchmark runs at a time. Two load generators on one GPU would make
both results meaningless.

---

## Configuration

Settings live in `~/.vllm-admin/settings.json` and are editable in the UI or by
hand.

| Setting | Default | Notes |
|---|---|---|
| `vllmBinDir` | auto-detected | Directory containing the `vllm` executable |
| `guidellmBinDir` | auto-detected | Keep separate from the vLLM environment |
| `cudaHome` | auto-detected | Passed to deployments as `CUDA_HOME`; vLLM needs `nvcc` here |
| `hfCacheDir` | `~/.cache/huggingface/hub` | Honours `HF_HUB_CACHE` / `HF_HOME` |
| `hfToken` | from `hf` CLI | Only needed for gated repos |
| `serveHost` | `127.0.0.1` | The address deployments bind to. Changing this exposes your models to the network |
| `portRangeStart` / `End` | 8000 / 8099 | Ports handed to deployments |
| `sampleIntervalMs` | 1000 | Telemetry rate |
| `telemetryRetentionHours` | 72 | Older samples are pruned on boot |
| `vramSafetyMargin` | 0.03 | Fraction of VRAM kept free by the guard rail |

Environment overrides: `VLLM_ADMIN_DATA_DIR`, `VLLM_BIN_DIR`, `HF_HUB_CACHE`,
`HF_HOME`, `HF_TOKEN`.

### Where things are kept

```
~/.vllm-admin/
  settings.json          your settings
  vllm-admin.db          SQLite: profiles, run history, telemetry, results
  logs/run-<id>.log      full stdout/stderr per deployment
  benchmarks/<id>/       GuideLLM's raw report and run log
  schema-cache/          parsed vLLM option schema, per version
```

Model weights are **not** stored here — they stay in the Hugging Face cache.
Deleting `~/.vllm-admin` resets the app without touching your models.

---

## Troubleshooting

**"The CUDA toolkit (nvcc) is not installed"**
vLLM compiles kernels at engine start and needs `nvcc`, which the NVIDIA
*driver* does not provide. `--enforce-eager` skips CUDA graph capture but **not**
kernel compilation, so it is not a workaround.

You probably already have a toolkit: PyTorch's wheels ship one inside
site-packages (`nvidia/cu13/`). The app looks there automatically and reports
what it found under **Settings → detected → cuda toolkit**. If it finds nothing,
install one into the vLLM environment:

```bash
pip install nvidia-cuda-nvcc      # or: uv pip install nvidia-cuda-nvcc
```

Prefer that over a distro package: it matches the CUDA version your torch build
was compiled for, which a system toolkit often does not.

**Kernel compilation fails after nvcc is found**
The pip toolkit is split across several packages that can drift apart, and the
error names which stage broke:

| Error | Cause | Fix |
|---|---|---|
| `CUDA compiler and CUDA toolkit headers are incompatible` | `nvidia-cuda-nvcc` newer than `nvidia-cuda-runtime` | Pin nvcc to the runtime's major.minor |
| `Unsupported .version 9.3; current version is '9.0'` | `nvidia-nvvm` / `nvidia-cuda-crt` newer than `nvcc` — the front end emits newer PTX than `ptxas` accepts | Pin all four to one version |
| `cannot find -lcudart` | pip layout has `lib/libcudart.so.13` but no `lib64/` and no bare `.so` symlink, which is what a real toolkit exposes | Add the symlinks (below) |
| `No such file or directory: 'ninja'` | build tool missing from the environment | `pip install ninja` |

Check they agree, and align them if not:

```bash
uv pip list | grep -E 'cuda-nvcc|cuda-crt|cuda-runtime|nvidia-nvvm'
uv pip install 'nvidia-cuda-nvcc==13.0.*' 'nvidia-cuda-crt==13.0.*' 'nvidia-nvvm==13.0.*'
```

Then complete the toolkit layout so the linker can find the runtime:

```bash
CU=<venv>/lib/python3.12/site-packages/nvidia/cu13
ln -s lib "$CU/lib64"
cd "$CU/lib" && for f in *.so.*; do ln -sf "$f" "${f%%.so.*}.so"; done
```

After changing any of this, clear the JIT cache so nothing stale is reused:
`rm -rf ~/.cache/flashinfer`.

**Kernel builds fail in Docker: "Failed to find C compiler" or "cannot execute 'cc1plus'"**
vLLM compiles at engine start — Triton and torch.compile need a C compiler, and
FlashInfer's nvcc JIT needs `g++`. The image installs `g++` and `libc6-dev`;
if you build your own, keep them. Then `rm -rf ~/.cache/flashinfer` so a failed
partial build isn't reused.

**Start refused before launch ("preflight")**
The app checked the model against what's on disk and the installed vLLM:

| Warning | Meaning | Fix |
|---|---|---|
| only partly downloaded: no `config.json` | usually a gated repo your account can't access yet | request access on the model's Hugging Face page |
| declares no model architecture | not a language model vLLM can serve (e.g. a time-series model) | — |
| installed vLLM does not support `<Arch>` | the architecture is newer than your vLLM | upgrade vLLM (a fresh venv, pointed to in Settings), or try `--trust-remote-code` |
| `--chat-template "x"` is neither a file nor template text | the flag takes a path or Jinja text, not a name | leave it empty to use the model's own template |

"start anyway" overrides any of these.

**"This model needs custom code to load"**
The repo's config or model class lives in the repo itself. Turn on
`--trust-remote-code`. It can also be needed when the built-in config class is
stricter than the repo's file (e.g. rejects an int where it expects a float).

**"Hugging Face refused access: this repo is gated"**
Your token works, but your account hasn't been granted this model. Accept the
licence on its page. (A missing token says "needs a token" instead.)

**"Out of GPU memory"**
Lower `--max-model-len` first — KV cache usually dominates. Then try
`--kv-cache-dtype fp8_e4m3` (roughly doubles the context that fits), a quantized
build of the model (AWQ/GPTQ/FP8), or stop another deployment. The model detail
panel will tell you the longest context that fits before you retry.

**Start refused with a VRAM warning**
The projection didn't fit in currently-free VRAM. The message names the context
length that would. If the model can't be sized at all you'll be told that
instead — "start anyway" is available in both cases.

**"Port is already in use"**
Something else holds the port. The app allocates from `portRangeStart` upward
and skips busy ports; widen the range in Settings if you've filled it.

**A deployment shows "crashed"**
Open it, or read `~/.vllm-admin/logs/run-<id>.log`. Common causes are already
translated into plain messages: OOM, gated repo, missing model, unsupported
architecture or quantization, custom code, bad chat template or tool parser,
missing compiler, port conflict. Anything else shows the log's last exception
line.

**A benchmark fails immediately**
Synthetic prompts have to be tokenized before they're sent, and GuideLLM
resolves the tokenizer from the model name. If your deployment's served name
isn't a Hugging Face repo id, set the **tokenizer** field to the real model.
The form warns when this applies.

**Stale processes after a crash**
On startup the app stops any vLLM process it previously supervised and marks
those runs as crashed. It can't re-adopt them — their output is gone — so
killing them is the honest outcome. Check with `nvidia-smi` if VRAM looks wrong.

**No GPU telemetry**
`nvidia-smi` must be on `PATH`. Settings reports whether it's reachable.

---

## Development

```bash
npm run dev         # dev server
npm test            # 144 tests
npm run typecheck   # tsc --noEmit
npm run lint
npm run build
```

Tests cover the logic that is easy to get subtly wrong, against captured
real-world fixtures: the vLLM `--help=all` parser, Prometheus histogram
percentiles and counter rates, VRAM estimation (validated against measured
figures for granite-4.1-8b), GuideLLM command construction and result parsing
(against a real report from `guidellm mock-server`), and the chat wire format
(against frames copied verbatim from a live vLLM chat stream).

Two Playwright tools drive the real app rather than a mock:

```bash
# One page, one screenshot.
node tools/shot.mjs http://localhost:3333/ out.png 1440 900

# Full walkthrough: configure a deployment in the UI, start it, wait for the
# engine to become healthy, drive real inference, hold a chat exchange with it,
# run a GuideLLM benchmark, and capture a screenshot at every step. Needs the
# app already running.
node tools/e2e.mjs --base http://localhost:3333 --model Qwen/Qwen3-0.6B --served qwen3-0.6b --out docs/images
```

`e2e.mjs` is what produced every screenshot in this README, so the docs always
show the actual product. It exits non-zero and captures a failure screenshot if
any step breaks, which makes it usable as a smoke test after a change.

See [LLD.md](./LLD.md) for the design: architecture, the option-schema parser,
the deployment lifecycle, the VRAM model, and the known limitations.

## llama.cpp deployments

vLLM remains the default backend. Select **llama.cpp** in the deployment form to
serve a Hugging Face GGUF repository or a readable local `.gguf` file. Install
llama.cpp yourself before using this backend; the app does not install or upgrade
it. Settings discovers `llama-server` first, then `llama` on PATH. Alternatively,
set the executable's full path and select **llama-server** or **llama serve** as
its invocation mode. Version/help probes time out after ten seconds, and launches
reject options absent from the installed binary's help.

For a Hub source, enter `owner/repository` and either a quantization such as
`Q4_K_M` or an exact Hub filename. For local sources, enter a filesystem path;
spaces are supported. Optional controls cover context size, GPU layers (`0` for
CPU-only inference), CPU threads, parallel slots, batch sizes, and projector
path. Unset performance options retain runtime defaults. The app owns the bind
address, port, model source, alias, and metrics switch. Preview/copy uses the same
argument builder as launch; command import remains vLLM-only.

The **LFM3-Omni preset** selects `LiquidAI/LFM3-Omni-2B-GGUF` with `Q4_K_M`,
`--reasoning off`, temperature zero, and a text-response system prompt in chat.
It requires a recognizable **b11960 / v0.8.0 or newer** build. Upgrade the executable
if the compatibility check fails. Hub launches preserve automatic companion
projector downloads. See the [Liquid AI model instructions](https://huggingface.co/LiquidAI/LFM3-Omni-2B-GGUF).

Hugging Face credentials are passed through `HF_TOKEN`, not command arguments.
The separate llama.cpp cache setting is passed through `LLAMA_CACHE`; these
runtime-managed downloads are outside the Models page's Hugging Face cache
manager. Local model files and explicit projectors must already exist.

Saved profiles, start/stop/restart, logs, observed GPU/host memory, streaming and
non-streaming text chat, cancellation, and GuideLLM targets work with both
backends. Restarts retain the run's executable, arguments, backend, and bind
address even after profile/settings edits. Token throughput comes from counter
deltas; unavailable engine metrics show “—”. Synthetic benchmarks targeting
llama.cpp require an explicit tokenizer repository. See the
[llama.cpp server API](https://github.com/ggml-org/llama.cpp/blob/master/tools/server/README.md).

Memory estimates are unavailable for llama.cpp, so its launches bypass the vLLM
VRAM gate. This is not a guarantee that a model fits. First-release scope is one
model per managed Linux process; media uploads, speech generation, realtime
voice, automatic installation, app-managed GGUF downloads, router mode, and
external-server attachment are not supported.

### Backend verification

Run `npm test`, `npm run lint`, `npm run typecheck`, and `npm run build`.
Lifecycle tests bind local ports and spawn isolated fixture processes. Browser
acceptance uses `node tools/llamacpp-e2e.mjs` after a production build; it creates
separate temporary app data and checks settings, profile editing, launch,
streaming/cancellation, restart, and a local CPU-only source. This fixture test
checks integration, not real model inference or hardware suitability.
