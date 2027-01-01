# Where lecturers report marks, and how Makdive can meet them

Makdive marks the papers. Marks then have to reach the school's own system. This note records what was checked, what was not, and the approach that works with all of them.

## What was found (and what was not)

| System | What it is | Way in for marks | Confidence |
|---|---|---|---|
| **CAMIS 2.0** (NESA, Rwanda) | The Comprehensive Assessment Management Information System used by Rwanda's **secondary-school** teachers (see [NESA's marks-recording guide](https://www.nesa.gov.rw/fileadmin/user_upload/NESA/Announcements/CAMIS_2.0_Marks_recording_User_Guide.pdf) and [camis.nesa.gov.rw](https://camis.nesa.gov.rw)). | Teachers type marks in the web portal, **Save**, then approve for final submission. The class list comes from the school's own student records. | A public API or bulk import was **not found**. The guide itself could not be opened from the build environment, so its exact screens are unverified. |
| **University of Rwanda** | Runs its own management information system. | No public lecturer marks-submission page was found. | Ask the registry or the college examinations office which system and format they use. |
| **Canvas** | Learning platform. | REST bulk endpoint `POST /api/v1/courses/{course_id}/assignments/{assignment_id}/submissions/update_grades` with `grade_data[<user_id>][posted_grade]`; also CSV gradebook import. See [this Canvas community thread](https://community.canvaslms.com/thread/18653-bulk-grade-imports-via-api). | Endpoint shape confirmed; check the current Canvas docs before building. |
| **Google Classroom** | Classroom tool. | `courses.courseWork.studentSubmissions.patch` sets `draftGrade` and `assignedGrade`, one submission per call. See [Google's guide](https://developers.google.com/workspace/classroom/guides/classroom-api/manage-grades). | Confirmed. |
| **Moodle** | Learning platform. | Web services and CSV grade import exist. | Not verified here. |
| **Excel / CSV** | What almost every registry and exam board accepts. | Upload or copy the columns. | Certain. |

CAMIS matters because about 97,000 secondary teachers are said to use it, so a secondary-school version of Makdive has a very large audience. It also means CAMIS is a *school* system: a university lecturer is unlikely to use it.

## The approach: meet every system where it is

No connection to the other system is required, and nothing is scraped or automated behind a login.

1. **The identifier is the school's own word.** A new exam says what its class lists call students (registration number, student number, national ID, index number, or any word). The marks sheet uses that heading.
2. **Marks sheet (Excel or CSV).** Identifier, name, marks, out of, percent, grade, result, status. Text that could run as a spreadsheet formula is neutralised. Headed with the lecturer's profile and marked *provisional* until released.
3. **Fill my class list.** Upload the list the destination gave you (CAMIS export, Moodle or Canvas gradebook, the registry's sheet). Makdive finds the identifier and marks columns, matches each row by identifier (ignoring case, spaces and dashes) and then by name, fills the marks, and returns the same file with its own layout, styles and other sheets intact. It reports papers with no match in either direction. The lecturer then uploads or copies it into the destination.
4. **Direct connectors later, only where there is a real API**, each needing the school's own credentials and an administrator's consent: Canvas (bulk grades), Google Classroom (per submission), Moodle (web services). Each is a one-way *push of released marks only*, with the same "nothing leaves until you release it" rule. CAMIS stays file-based unless NESA offers access; the route for that is a written request to NESA.

## What Makdive will not do

- Log in to a school system for the lecturer, or drive its web pages automatically. That breaks most systems' terms, is fragile, and puts a password in our hands.
- Send anything that has not been released by the lecturer.
- Send names to an AI. Names appear only in files the lecturer downloads.
