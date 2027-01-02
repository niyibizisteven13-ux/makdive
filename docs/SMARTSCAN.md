# SmartScan

Scanning handwritten scripts with a phone camera (or uploaded photos), inside Makdive.

**Open it:** ask the AI app for `makdive_start_smartscan` (give the registration number and, if known, the number of pages). It returns a private link, valid two hours, for that one examination. Open it on the phone.

**What happens to every page**
1. The photo is stored untouched (the *original*). It is never modified.
2. A background job finds the sheet, crops away the desk, straightens the perspective, turns a sideways sheet upright, then enhances it (Document, Handwriting, Black & white, Colour, or Original) and checks its quality.
3. The lecturer reviews: hold to compare with the original, change the mode, rotate, drag the four corners, retake, delete, reorder.
4. Saving builds one script from the enhanced pages and files it in the examination through the normal route. Reading, marking, annotation and records are the existing ones. The submission keeps, for each page, the original, the enhanced copy, the mode, rotation, corners and quality warnings (`submission.scan`).

**Safety rules built in**
- Enhancement never adds, redraws or completes writing. A test measures that pencil, faint pencil, ink, colours, fraction bars, crossed-out work and marks at the page edge survive every mode, and that nothing appears on blank paper.
- One scan is one student: saving needs a registration number, and a number already in the examination is refused.
- Warnings (blur, low resolution, cropped edges, missing corners, shadow, glare, poor light, duplicate pages, missing pages) are shown; the lecturer decides. Difficult handwriting is never a reason to refuse a page.
- Pages are kept on the server from the first photo, so a refresh or a dropped connection loses nothing. Pages processing when the server restarts are queued again.
- Pictures are sent only through the signed link's endpoints (private, not cached), never from public file addresses. A link reaches one lecturer's one examination.

**Limits (see the release notes)**: live edge detection is a guide running on the phone; the server does the careful detection on the full photo. Upside-down pages are turned with the Rotate button (only sideways sheets are turned automatically). One photo of several pages is not split.

## Throughput and the AI engine

- **ChatGPT is the examiner.** The server needs no AI key to mark: `makdive_mark_all_students` says so and hands the scripts over in groups; the AI reads each script in one call (`makdive_get_script_pages`, rows numbered), saves a group in one call (`makdive_propose_marks_batch`) citing rows as evidence, and Makdive builds the reading from those citations and draws each mark beside them. With a server key, Makdive's own marker still works in the background as before.
- **Page scanning runs on worker threads** (`SCAN_WORKERS`, default up to 3; `0` runs it in the main thread). Measured here on 8 photos of 7.7 MP: 18.1 s one after another in the main thread, freezing the server for up to 1.2 s at a time; 7.4 s on the pool, with the server frozen for about 6 ms. `npm run build` also builds `dist/scanWorker.js`, which must be deployed with `dist/server.js`.
- ChatGPT's own calls are paced by ChatGPT; Makdive cannot speed those up.
