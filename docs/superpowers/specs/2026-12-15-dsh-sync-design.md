# HeyBuddy desktop sync

The local import predates this Git history. Treat dsh-v0.2.0-rc.2 as the inferred content baseline. Connect that revision with a tree-preserving merge before integrating dsh-v0.3.0-rc.2. This retains the import and upstream history, including customizations already present in the first snapshot.

## Approaches

The selected full merge carries the complete upstream release and establishes ancestry for later updates. Stepping through 0.2.2 adds a second conflict resolution cycle. Selective backports leave the two histories separate.

## Desktop

Use Electron Legacy 44.12.2 with embedded Node 24.23.0 for both Win7 architectures, modern Windows x64, Kylin and macOS. Preserve the HeyBuddy home, account extension, optional model metadata, gateway update feed, WinPTY, PythonVista, native compatibility overlay and downstream bundle export. Remove Computer Use at Win7 materialization and block native activation on Windows NT 6.1. Keep the shared core distributable unchanged by target selection. No push, tag or publication.
