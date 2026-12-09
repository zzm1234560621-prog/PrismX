# Third-Party Notices

PrismX itself is licensed under the MIT License (see [LICENSE](LICENSE)).

The **source code** of this repository uses only `react` / `react-dom` at runtime
(both MIT, bundled into the renderer by Vite). The **compiled desktop builds**
(`PrismX-Setup-*.exe`, the portable `.zip`, the macOS `.dmg` and the Linux
`.tar.gz`) additionally redistribute the third-party programs listed below.
Those programs are **not** covered by the MIT license above, and their terms
travel with the shipped binaries.

If you redistribute a PrismX build — forked releases, mirrors, pre-installs,
docker images — you are responsible for carrying every item in this file along
with it.

---

## 1. sing-box — GPL-3.0 (required for distribution)

| | |
|---|---|
| Component | `sing-box` (the routing / proxy core) |
| Pinned version | **v1.14.7** (see `scripts/download-singbox.mjs`) |
| Upstream | https://github.com/SagerNet/sing-box |
| License | GNU General Public License, version 3 |
| Verbatim text | [`licenses/sing-box-GPL-3.0.txt`](licenses/sing-box-GPL-3.0.txt) |
| Shipped as | `resources/bin/sing-box.exe` (Windows), `Contents/Resources/bin/sing-box` (macOS), `resources/bin/sing-box` (Linux) |

**How PrismX uses it.** PrismX does **not** link against sing-box and does not
contain any sing-box source code. It runs the upstream binary as a **separate
child process** (`spawn`/`execFile` from `src/main/core/singboxManager.ts`),
talks to it over its own loopback ports, and hands it a generated JSON config.
Under GPL-3.0 that is the "separate program / mere aggregation" case: the
sing-box binary and PrismX are independent works, so PrismX's own MIT-licensed
source is not forced to become GPL. Only the **binary itself** stays GPL-3.0.

**Corresponding source.** GPL-3.0 requires that recipients of the binary can
get the exact corresponding source of the GPL program being distributed.
Pinned version v1.14.7 is built from the upstream tag of the same name:

- Source: https://github.com/SagerNet/sing-box/tree/v1.14.7
- Release: https://github.com/SagerNet/sing-box/releases/tag/v1.14.7
- PrismX does not patch sing-box. The shipped binary is the upstream release
  asset downloaded byte-for-byte by `scripts/download-singbox.mjs`, which is why
  the upstream tag alone satisfies the source requirement.

**Obligations if you ship a build:**

1. Keep `licenses/sing-box-GPL-3.0.txt` inside the package (the packaging
   scripts copy it automatically).
2. Keep this notice inside the package.
3. Tell recipients where to obtain the corresponding source (the two URLs above
   are sufficient because the binary is unmodified upstream output).
4. Do **not** add terms that forbid reverse-engineering or redistribution of the
   sing-box binary itself — GPL-3.0 forbids such extra restrictions on the
   covered work. Restrictions on PrismX's own MIT code are likewise not allowed
   by MIT, but you may still add trademark / branding terms around the name.

**Windows only:** sing-box's Windows build embeds the Wintun driver DLL used for
the TUN adapter. Wintun is shipped by the WireGuard project under its own
license; consult https://www.wintun.net/ for the current terms. PrismX does not
modify or separately redistribute Wintun — it is present only because the
upstream sing-box binary contains it.

---

## 2. Electron / Chromium — MIT + BSD-style

| | |
|---|---|
| Component | Electron 35 (embeds Chromium 134 and Node.js 22) |
| License | MIT (Electron, Node.js); BSD-3-Clause and others (Chromium) |
| Shipped as | The `PrismX.exe` / `PrismX.app` / `prismx` runtime itself |

Electron's own distributables already ship `LICENSE` and
`LICENSES.chromium.html` at the root of every PrismX build. Do not delete them:
they are the license texts for the runtime that makes up most of the shipped
bytes.

---

## 3. npm runtime dependencies

| Component | Version | License | Ships to users |
|---|---|---|---|
| `react` | ^19.0.0 | MIT | yes — bundled into `dist/renderer` |
| `react-dom` | ^19.0.0 | MIT | yes — bundled into `dist/renderer` |

Everything else in `package.json` (`vite`, `esbuild`, `typescript`, `electron`
as a devDependency, `@playwright/test`, `eslint`, …) is a **build-time** tool and
is not redistributed.

---

## 4. What is *not* bundled

- No subscription providers, node lists or credentials ship in the repository
  or in the build artifacts. `bin/` and `release/` are git-ignored.
- No proprietary upstream components (Multilogin, AdsPower, GoLogin, etc.) are
  used or required.

---

## Reporting an omission

If you believe a component shipped in a PrismX build is missing from this list,
open an issue at https://github.com/zzm1234560621-prog/PrismX/issues with the
file path inside the build and we will add it.
