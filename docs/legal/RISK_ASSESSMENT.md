# Risk assessment (data protection impact assessment, plain version)

*DRAFT for legal review. Internal; to be shown to the NCSA on request.*

**Processing:** photographing and storing students' handwritten examination papers, reading them with AI, marking, keeping records, and showing results to students by link.

**Why it is sensitive:** students' work and results are private and can affect their futures; many students are children; handwriting can reveal identity; AI can be wrong.

| Risk | Who is affected | What already reduces it | What is still open |
|---|---|---|---|
| Another person opens a student's result link | Student | Links are unguessable, expire, can be switched off; students must enter their number or name; optional PIN or number+name; only released results show; failed guesses are limited | Someone who knows a classmate's number can open the class link unless a PIN or number+name is used (shown to the lecturer in the setup) |
| AI misreads handwriting and gives a wrong mark | Student | Lecturer approves marks; uncertain readings flagged; original paper always kept and shown | Lecturers may approve without checking; training needed |
| Papers stored or sent outside Rwanda without authorisation | Students | [NCSA authorisation status] | Authorisation or move storage to Rwanda |
| Names sent to AI providers | Students | Registration numbers only are sent | Free-text on a paper may contain a name: cannot be fully prevented |
| Unauthorised access by staff or attackers | Students, lecturers | Each lecturer sees only their own data; sign-in with email or passkey; records screen lock | Formal penetration test not yet done; backups and access logging to be confirmed |
| Data kept longer than needed | Students | Fixed retention periods (Privacy Policy section 8) | Institution-specific periods to be agreed |
| Children's data without valid consent | Children | Institution is responsible under the agreement | Schools must be told plainly in the onboarding |
| AI provider keeps or trains on papers | Students | [provider's commercial terms] | Confirm the terms and settings in use |

**Conclusion:** [TO BE COMPLETED WITH THE ADVOCATE AND DPO: whether risk is acceptable once the open items are closed.]
