# browser2

A real Chrome for agents, in one Go binary. It replaces the Node tools in this repository once
it has proven itself; until then both exist and share no state.

- **Looks like a normal browser.** Real Chrome, optionally on a copy of a real profile. No
  automation flags, no `Runtime.enable`, nothing stored in the page. Headless reports the same
  identity as a window. Input goes through Chrome's own input pipeline and is paced like a person.
- **One owner per browser.** `start` launches a small host process that owns one Chrome. Commands
  talk to it over a private Unix socket. The host ends the browser when it has been idle too long
  or has lived too long, and removes what it created.
- **Small surface.** `start stop ps nav read act shot record eval config mcp`. Output is short,
  text first, and names things by id.
- **Recordings that relate things.** One recording holds the steps, a frame before and after each
  step, and the requests each step caused. `record summary` is the first thing to read.

## Build and try

```bash
cd browser2
go build -o browser2 .
./browser2 --help

./browser2 start                      # headless; prints the session name
./browser2 nav example.com
./browser2 read                       # outline with refs such as [e1]
./browser2 act click e1
./browser2 stop
```

Every command has `--help`. `start --profile <name>` runs on a copy of a Chrome profile, with the
Google session removed unless `--include-google` is given. `start --windowed` opens a window.

## Test

```bash
go test -count=1 ./...
```

The suite launches real Chrome, headless and in a window, against a local page. It needs Chrome,
and `ffmpeg` and `sqlite3` for the tests of the video layer and the profile copy.

## Requirements

Chrome or Chromium. `sqlite3` for `--profile` (it strips the Google identity from the copy).
`ffmpeg` only for `record --video` and `record review`. macOS and Linux.

## Not done

- On Linux, headless reports a default 1920x1080 display instead of mirroring the real one.
- One session per profile copy at a time.
- Frames in other processes (cross-site iframes) are read and clicked, but that path has no test.
