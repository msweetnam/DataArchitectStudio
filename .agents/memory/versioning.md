---
name: App versioning rule
description: User-required version bump on every functional change.
---
- Bump APP_VERSION (minor for new functionality, patch for fixes) and add a CHANGELOG.md entry with every change that ships functionality. Started at 1.0.0 on 2026-12-11.
  **Why:** the user wants to "know exactly what version i'm looking at when working with the app".
  **How to apply:** part of finishing any feature task, including task-agent work; when merges collide, take the higher number and bump once more.
