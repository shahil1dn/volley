# Making and running a talk

One Volley session can hold a whole talk: slides, with polls, word clouds, feedback forms and Q&A between
them. You (or a coding agent) write it as a folder of files, the laptop tool uploads it as one room, and the
host drives it from a phone. For a few activities without slides, use the form at `/decks` instead.

## 1. Write it

Copy `talks/template/` to `talks/<short-name>-<yyyy-mm-dd>/` and edit it.

- **`deck/deck.json`**: `order` lists the slide ids in running order.
- **`deck/slides/<id>.html`**: one `<section>` a file, written for a 1920×1080 screen. Speaker notes go in an
  `<aside>`: they show only on the host's phone.
- **`deck/deck.css`**: the look. The tool puts the colours and fonts of `src/lib/brand.ts` into every slide
  (`--paper`, `--ink`, `--accent`, `--font-display`…), so the template follows your brand as it stands.
- **Click-by-click reveals**: give a part `class="fragment"`. Each click becomes its own step.
- **Pictures**: put the files in `static/talks/<short-name>/` (the folder's name without its date) and use
  `src="assets/<file>"`. Font files go in `static/fonts/`, the only folder slides can load a font from. They ship with the site, so a new picture needs a deploy before a room can show it.
- **`activities.json`**: `[{ "after": "<slide id>", "type", "prompt", … }]`, in order. `"after": "<id>#n"` puts
  the activity after that slide's n-th screen, where screen 1 is the slide before any click: use `#1` for a quiz
  poll, so people vote before the next click reveals the answer.

| Type | Also needs |
|---|---|
| `poll` | `options`, all different |
| `word_cloud`, `qna` | nothing |
| `feedback` | `questions`, each `{ "text", "scale" }`, scale `stars`, `ten` or `words` |
| `thanks` | nothing; `prompt` is the message |

The limits live in `src/lib/session-limits.ts`, and `check` reports anything over them.

**Slides are shown in a locked frame** (ADR-019): no scripts, no forms, no frames, and nothing loaded from another
site. The tool strips those; don't rely on it. Write the notes for what each press does: a poll's bars stay off
the projector until the host presses Show results (ADR-022).

## 2. Check, look, upload

`node scripts/talk/volley.ts` with no arguments prints its help. It needs Node 22.18 or newer, `npm install`, and
for `preview`, once, `npx playwright install chromium`.

| Command | What it does |
|---|---|
| `login --site <address>` | The host only, in their own terminal: signs in for 12 hours. The password is never stored. |
| `whoami` | Is there a usable sign-in, and until when. |
| `check talks/<name>` | Builds the talk and lists any problem. |
| `preview talks/<name>` | A picture of every slide and a sheet to look at. Fix anything that "Doesn't fit the screen". |
| `upload talks/<name>` | Uploads it as one new room and opens the launch page on the laptop. Each run makes another room. |
| `phone <code>` | A fresh launch page with a new phone QR code (each works for 10 minutes). |
| `status <code>` | Started or not, and which step it is on. |
| `start <code>` | Starts it, the same as Start session on the phone. |
| `logout` | Forgets the saved sign-in. |

Add `--json` for output an agent can read, and `--no-open` to stop it opening the launch page. The sign-in, the
launch pages and the previews are kept in `~/.volley`, outside the repository.

**Keep the launch page, the phone QR code and the control page off the projector**: whoever opens the phone link
drives the room.

**If you are a coding agent:** the host runs `login` themselves, because it asks for their password. Look at the preview
pictures before you upload. Give the phone's QR code or link to nobody but the host, and never end a session for them.

## 3. Before the day

- Upload a **rehearsal room** and click through all of it on a second screen, with the phone as the remote, on the
  site you will use. Then upload the real one once, and write its code down.
- Don't click through the real room: showing a feedback form's results closes it for good.
- Put the feedback form before the closing Q&A, because people leave early.
- If you deploy after the projector page is open, reload it.

## 4. In the room

1. Set the laptop's display to **Extended**, not Mirror, or the phone QR code shows on the projector.
2. Open `https://<your site>/run/<code>` on the projector and go full screen. It needs no sign-in.
3. Run `phone <code>`, scan the QR code from the laptop's own screen, and close it. Check that the phone shows the
   right room code and step 1.
4. Press **Start session** on the phone.

Afterwards, "Download results (CSV)" on the control page has the answers. They are deleted 24 hours after the session
ends. The file holds what people typed, so delete your copies when you are done with them.

**Slides and speaker notes are not deleted**: each upload keeps its own copy in your database. Don't put anything private
in the notes. Anyone with the room code can read the slides shown so far until the room is deleted, 24 hours after it ends.
