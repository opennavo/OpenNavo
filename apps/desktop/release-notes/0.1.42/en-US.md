## New

- System Monitor is now a four-tab workspace. **Processes** offers tree, list and by-app views with a process inspector and port-aware search; **Performance** adds per-core CPU and sensor charts; **History** keeps five-second trends you can rewind, pin and jump to peaks; **Connections & Ports** lists sockets with protocol and state filters and links each one to its process.

## Improvements

- Update All now downloads queued direct app updates ahead of their turn too, not just Homebrew updates. Updates from Sparkle, Electron, GitHub and vendor feeds no longer wait for the previous install to finish, and the install reuses the verified download. Installs still run one at a time.
- OpenNavo uses less memory and responds faster: windows and background web views are created only when needed and released after idling, heavy work no longer blocks the interface, and large process and app lists stay smooth while scrolling.
