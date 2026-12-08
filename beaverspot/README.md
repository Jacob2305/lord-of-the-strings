# BeaverSpot

## Run it locally

The pages load their data with `fetch()`, which browsers block if you just
double-click an HTML file. Use a local server instead:

- **VS Code:** install the "Live Server" extension, right-click `index.html`, choose "Open with Live Server".
- **Or terminal:** run `python -m http.server 8000` in this folder, then open http://localhost:8000

## Pages

Home → building → floor:

| Page | What it is |
|---|---|
| `index.html` | Home: campus photo and building tiles |
| `building.html#/nac` | One building: its floors and "browse by type" links (study spaces, food, printers, restrooms…) |
| `floor.html#/nac/6` | Zoomable floor plan. `floor.html#/nac/6/6313` opens with that room selected; `floor.html?place=<id>#/nac/6` to show a note for a place from `data/places.json` that has no exact spot on the map |
| `search.html?q=library` | Search results: every place and room that matches. `&type=dining` (or study, service, lab, office, theater, lounge, restroom, other) and `&building=nac` narrow it. With no query it lists every place by category |
| `room.html#/nac/room/6313` | One room's profile: rating, photos, reviews and amenities. Linked from the floor page's room details |
| `account.html` | Sign in, create an account, reset a password, edit your profile (name and photo) |

**Routes.** Building, floor and room are in the URL hash, like a path (`#/nac`,
`#/nac/6`, `#/nac/6/6313`, `#/nac/room/6313`); `js/site.js` reads them (see
"routes" there) and every page gets them from `BeaverSite.params()`. Any page
sends a route to the page that shows it, so `index.html#/nac/6/6313` is a valid
short link. On the floor page, opening or closing a room updates the hash
without reloading, so Back/Forward step through the rooms you opened. Old
`?building=…&floor=…&room=…` links still work and are rewritten to the hash form.
Build links with `BeaverSite.href(page, { building, floor, room })`, or
`BeaverSite.link(oldStyleUrl)` for the `page` values in `data/buildings.json`.

NAC floors 1–8 are mapped (see `data/buildings.json`). The other buildings show as "Coming soon".

## Folder layout

| Path | What it is |
|---|---|
| `data/buildings.json` | Buildings, their photos (path, focal point, alt text) and which floors are live. The home and building pages are drawn from this. |
| `data/floor-6.json` | Every room on NAC floor 6 (shapes and labels). Made by the scripts in `tools/`. |
| `data/places.json` | Named places: offices, services, libraries, food, theaters, labs, lounges, also some in other buildings. Searchable; copied onto the floor maps by `../scripts/apply-places.py`. See "Places and search" below. |
| `data/amenities-6.json` | The amenity database for NAC floor 6: seats, outlets, microwave, Wi-Fi, noise, natural light and hours for each room, entered by hand. Kept separate from `floor-6.json` so regenerating the plan doesn't wipe it. See "Adding amenities" below. |
| `css/site.css`, `js/site.js` | Shared colors, fonts, header, breadcrumb, footer and the photo placeholder |
| `js/places.js` | Loads `data/places.json`; the search box in the header (and on the home page) and its ranking; the "about this place" block on the floor and room pages |
| `css/search.css`, `js/search.js` | Search results page |
| `css/home.css`, `js/home.js` | Home page |
| `css/building.css`, `js/building.js` | Building page |
| `css/floor.css`, `js/floor.js` | Floor plan page |
| `js/route.js` | Walking directions: path finding and turn-by-turn steps (used by `floor.js`). On the floor page, "Get directions" next to a room's name hides the side panels, lights up the floor's stairs, elevators and escalators, and asks where you are coming from (tap one of them, any room, or pick from the list in the card); the route and steps then show on the map. Esc or ✕ brings the room panel back. |
| `js/reviews.js` | Student reviews on the floor page: in Supabase when it is set up (see "Backend setup"), otherwise in the browser's localStorage. `reviews.ts` is its typed copy: keep them in step. It follows `floor.js` through the `beaverspot:floorready` / `beaverspot:roomchange` events. |
| `js/supabase-config.js` | Your Supabase project URL and anon key. Empty = no accounts; the site still works. |
| `js/backend.js` | Everything that talks to Supabase (sign-in, profiles, reviews, photos) on `window.BeaverAPI`, plus the sign-in control in the header |
| `css/room.css`, `js/room.js` | Room profile page |
| `css/account.css`, `js/account.js` | Account page |
| `../supabase/` | The database: `schema.sql` (tables, security rules, storage), `seed-rooms.mjs` → `seed.sql` (the rooms list) |
| `images/source/` | The building photos and the floor-sign photos the plan was traced from |
| `tools/` | Scripts that turn the sign photos into `data/floor-6.json`, plus page tests (see `tools/README.md`) |

## Map colors, room names and categories

`js/floor.js` colors each space by kind (`css/floor.css`, the `--fp-*` tokens, with a dark set under `body[data-theme="dark"]`):
ordinary rooms are white, restrooms teal, stairs amber, escalators apricot, elevators blue, entrances green.
Stairs, elevators, escalators and entrances are all `"type": "core"` in the floor files; the kind comes from the label ("Stair", "Elev", "Esc", "Entrance").

A room (`"type": "room"`) can also have:

| Field | What it does |
|---|---|
| `"name"` | Shown under the room number when zoomed in, as the details title ("Aronow Theater", with "Room 1101" in the line above) and in screen-reader labels. |
| `"category"` | Tints the room and adds a key entry on that floor. One of `library`, `study`, `lab`, `theater`, `dining`, `service`, `office`, `lounge`, `other` (anything else counts as `other`). |

Both are written by `scripts/apply-places.py` from `data/places.json` (see "Places and search"); edit that file, not the floor files, or the next run overwrites your change.

The map key only lists what the floor actually has.

## Places and search

`data/places.json` lists named places, gathered from ccny.cuny.edu (December 2026): department and dean's offices,
student services, the library, food, theaters, computer labs, lounges and student media. Each place has a
`building`, `floor` and `room` as CCNY writes them (`1/205B` → floor `"1"`, room `"1205B"`; `room: null` when only the
floor is known), a `category` (the map's color key), `keywords` for search, and a `description`, `hours`, `url`
(official page), `sources`, `confidence` and `notes`. The `_readme` at the top of the file explains every field.

- **confidence**: `high` = current official page; `medium` = one source or older; `low` = old or unconfirmed.
  Low places are searchable and show as "Possibly…" in a room's details, but never label the map.
- **alsoRooms**: more map rooms a place covers (Cohen Library's 5/300s).
- **primary**: wins when several places share one map room (for example 1/340 and 1/340A).
- Places in other buildings (Registrar in Wille, Counseling in Marshak…) are searchable and say "Not mapped yet".

After editing `places.json`, copy the names and categories onto the floor maps:

```sh
python3 scripts/apply-places.py      # from the repo root; safe to run again
node supabase/seed-rooms.mjs         # optional: refresh room names in the Supabase seed
```

The script finds each room by number or alias. A sub-room that isn't drawn (`1205B`) goes to its parent
(`1205`) and is added to the parent's aliases, so `?room=1205B` still works. It prints the places whose room
isn't on the map; those link to their floor with a note instead.

**Search** (`js/places.js`) matches room numbers (`6313`, `6/313`, `1/205B`) and words in a place's name,
keywords, category, building and description, so "registrar" finds One Stop and the Registrar in Wille,
and "bathroom" finds each floor's restrooms. Results on a mapped floor rank first.

## Changing a photo

Replace the file in `images/source/`, or point `image` in `data/buildings.json`
at a new one. If a file is missing, the page shows a placeholder naming the path
it expected, so nothing looks broken.

## Adding amenities

Open `data/amenities-6.json` and add an entry under `"rooms"`, keyed by the room
number as it appears on the plan. Copy the shape of `_example`; the `_readme`
list in the file explains each field and its allowed values. Every field is
optional: anything you leave out shows as "Not checked", and rooms with no
entry show "No amenity info for this room yet."

```json
"rooms": {
  "6313": { "capacity": 30, "outlets": "some", "wifi": "good",
            "noise": "quiet", "hours": "Mon–Fri 8am–10pm", "checked": "2026-10-17" }
}
```

A misspelled value (say `"noise": "lowd"`) still shows on the page as typed, and
the browser console logs a warning naming the room, so typos are easy to spot.
The **Filter by amenity** buttons on the floor page (Quiet, Outlets, Good Wi-Fi,
6+ seats) use this file: rooms matching every chosen
filter are highlighted on the map and listed in the sidebar. A room only matches
if its entry has the field the filter checks, so unfilled rooms never show up.
The filter rules are `FILTERS` in `js/floor.js`.

**Amenities in "Leave a Review"**: the review form in a room's details panel
also has amenity controls: sliders for outlets, Wi-Fi and noise, and boxes for
seats and hours, each starting at N/A. Changes show at once in the amenity boxes
and the filters; **Submit Review** posts the review and then saves them in
Supabase (`amenity_reports`, one per student per room). What a room shows is
the average of the amenities file and every student's report: outlets, Wi-Fi and
noise by average step on their scale (Quiet + Loud = Moderate), seats by average
number, hours by newest. Microwave and natural light
are no longer shown, even if a file still has them.

For another floor, add an `amenities-<floor>.json` and point that floor's
`"amenities"` entry in `data/buildings.json` at it.

## Backend setup (accounts, reviews, photos)

Accounts, shared reviews and room photos run on [Supabase](https://supabase.com)
(hosted Postgres + sign-in + file storage, free tier is plenty). The site itself
stays static: no server to run. Until you do the steps below, `js/supabase-config.js`
is empty and the site works as before, with reviews saved in each browser and the
account pages saying accounts are not set up yet.

1. **Create a project.** Sign in at supabase.com, *New project*, pick a name,
   a database password (save it somewhere) and a region near New York (e.g. East US).
2. **Make the tables.** In the project: *SQL Editor* > *New query*, paste all of
   `supabase/schema.sql`, *Run*. This makes the tables, the security rules (Row
   Level Security), the `room-photos` and `avatars` storage buckets and their
   upload rules. It is safe to run again after changes (run it again after pulling
   a change to it, e.g. the `amenity_reports` table that saves the amenities in "Leave a Review").
3. **Load the rooms.** Same place: paste `supabase/seed.sql`, *Run*. Reviews and
   photos can only point at rooms in this table. When a floor is added, run
   `node supabase/seed-rooms.mjs` from the repo root to regenerate `seed.sql`,
   then run it again (it only adds or updates rooms, never deletes).
4. **Paste the keys.** *Project Settings* > *API*: copy the *Project URL* and the
   *anon public* key into `js/supabase-config.js`. The anon key is meant to be
   public (it can only do what the security rules allow), so committing it is fine.
   Never put the `service_role` key in the site.
5. **Sign-in settings.** *Authentication* > *URL Configuration*: set *Site URL*
   to where the site lives (e.g. `https://<you>.github.io/lord-of-the-strings/beaverspot/`)
   and add every address you use under *Redirect URLs*, including the local one,
   e.g. `http://localhost:8000/**` and `http://127.0.0.1:5500/**` (Live Server).
   Confirmation and password-reset emails link back to `account.html` there.
   *Authentication* > *Providers* > *Email* is on by default; while testing you can
   turn off *Confirm email* to skip the confirmation step.
6. **Google sign-in (optional).** *Authentication* > *Providers* > *Google*: follow
   the guide there to make a Google OAuth client, paste its ID and secret, then
   set `googleAuth: true` in `js/supabase-config.js` to show the button.

How it fits together:

- **Tables:** `profiles` (one per account, made automatically at sign-up),
  `rooms` (`id` like `nac-6313`), `reviews` (1–5 stars + comment, one per person
  per room; posting again edits it), `room_photos` (points at a file in the
  `room-photos` bucket), and the `room_ratings` view (average + count per room).
- **Who can do what:** anyone can read everything; only signed-in users can post,
  always as themselves; people can edit or delete only their own profile, reviews
  and photos. Photos go in `room-photos/<their user id>/...`, max 5 MB, JPEG/PNG/WebP;
  the site shrinks them to 1600 px JPEG before uploading. Avatars: 256 px, max 1 MB.
- **Moderation:** to remove someone else's review or photo, delete the row in
  *Table Editor* (and the file under *Storage*) as the project owner.
