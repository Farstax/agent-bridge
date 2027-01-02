# Desk dependency notices

The Desk follows the repository's Apache-2.0 license. Its third-party libraries retain their own licenses. The npm lock is generated from public, pinned direct dependencies; no proprietary dependencies or branded assets are included.

Before publishing a compiled Desk bundle, generate third-party notices from the exact installed lock with `node build-notices.mjs` after the build. Include `dist/THIRD-PARTY-NOTICES.txt` in the release artifact and verify the installed inventory and any newly added assets. The script fails if an installed dependency has no license/notice and no documented exact-version exception. It intentionally includes build dependencies.

Additional notice sources:
- `licenses/esbuild-0.28.2.txt`: esbuild 0.28.2 upstream LICENSE.md (MIT; https://github.com/evanw/esbuild/blob/v0.28.2/LICENSE.md).
- `licenses/remark-math-6.0.0.txt`: remark-math 6.0.0 npm gitHead d5d0660b150810a535bbb07eac6cc96a4510aa24 (MIT; https://github.com/remarkjs/remark-math/blob/d5d0660b150810a535bbb07eac6cc96a4510aa24/license).
- `licenses/katex-fonts.txt`: upstream KaTeX fonts MIT license (Git blob 37e0aef7e44ca128122878d73da95fb6f4a481ee; https://github.com/KaTeX/katex-fonts/blob/master/LICENSE).

Current resolved exceptional licenses: elkjs 0.9.3 EPL-2.0 (the upstream source URL is included in the generated notice); caniuse-lite 1.0.30001835 CC-BY-4.0; DOMPurify 3.5.3 dual licensed MPL-2.0 or Apache-2.0 (choose Apache-2.0); khroma 2.1.0 MIT despite missing npm lock license metadata. Re-check all of these if any resolution changes.
