# Chats on a Mac reuse what Xcode compiled

## Problem

Every new chat on a person's own Mac compiles an app from nothing, about a minute on an M2 Pro for a
mid-sized app and far more on slower Macs. Raphaël asked for it on 2026-12-28. Idea
`01MAX4AMHCEDBXZJECR2ZBE27C`.

## Research

- Xcode has a compile cache (`COMPILATION_CACHE_ENABLE_CACHING`). A result is found again only if the paths in
  the command are the same. Prefix mapping makes them the same for different folders.
- Measured on the rented Mac (M2 Pro, Xcode 27.0, IceCubesApp): first build 61.0 s; the same app in another
  folder with a copy of the cache 32.7 s with no miss; mapping only the build folder 58.1 s.
- Mapped paths also change `#filePath`, so tests that read files next to their source fail. Unit and UI test
  targets and builds with coverage are left out.
- `cp -c` makes a copy on Apple's file system without time or space.
- Everyone on macOS can give a file of root a second name, so root must not take over linked files.
- With fixed paths a coverage report leaves the app's own files out. Xcode measures coverage in every build of a
  Swift package, also in a plain one, so nothing is reused there without `CLANG_COVERAGE_MAPPING=NO`.
- Copying the package cache as well saved only 2.4 s, so it is left out.

## Checklist

- [x] A cache and a settings file for each chat, before its agent starts
- [x] A copy for each project and version of Xcode when a chat sleeps, only root's; none when it is deleted
- [x] Its size cannot hold up a chat: a move when it sleeps, sorting afterwards, 30 s for the copy at the start
- [x] New and woken chats start with it
- [x] Limits: 10 GB, 100,000 files, a week, full disk
- [x] Nothing changes on Linux or with an older Xcode
- [x] Help page, security page, agent instructions
- [x] Live test on a real Mac: `TestBuildsOnARealMac`, second chat 94 hits, 0 misses (also at b7a74808f)
- [x] Two real SAM chats on staging: IceCubesApp for both simulator architectures took 105 s in the first and 48.8 s in the second, with all 1,694 steps reused

## Acceptance criteria

- [x] The first build of a second chat on the same project reuses the results of the first
- [x] A chat on another project does not
- [x] A chat cannot open or change what is kept, or have root take over a file that is not its own
- [x] Tests that read files next to their source pass, and errors name the real file
