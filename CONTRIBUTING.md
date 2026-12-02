# Contributing to ArkMax

Thanks for helping. ArkMax is GPL-3.0; by contributing you agree your work is released under the same license.

## Getting set up

See **Build from source** in the [README](README.md). Run `node sync.js` whenever you change anything in `shared/`,
because both apps use copies of it.

## Ground rules

- **UI matters most.** ArkMax has a deliberate brutalist look: mono type, square corners, hard 1px lines, one accent
  color per agent. Put new colors and sizes in `shared/theme.css` tokens, not inline, and include a screenshot in UI PRs.
- **Keep it small.** Prefer platform features and existing helpers over new dependencies. Explain any new dependency
  in the PR.
- **Windows first.** Test on Windows 10 and 11 if you can. Mind the 260-character path limit when packaging.
- **Never weaken the relay.** Everything crossing the relay stays end-to-end encrypted (`shared/rc.js`).

## Pull requests

1. Fork, branch from `main`, keep the change focused.
2. Describe what changed and how you tested it (dev run, packaged build, phone).
3. Add a line under a new version heading in `CHANGELOG.md`.

## Releases

Maintainers bump `desktop/package.json` `version` and `android/app/build.gradle` `versionName` + `versionCode`
together, update the changelog, commit, tag `vX.Y.Z`, and attach the installer, portable exe and APK to a GitHub
release.

## Reporting bugs

Open an issue with your Windows version, ArkMax version (shown in the sidebar), the agent CLI involved, and steps to
reproduce. Screenshots help a lot.
