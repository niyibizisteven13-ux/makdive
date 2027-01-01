# Data breach procedure

*DRAFT for legal review. Internal.*

A breach is any loss, leak, unauthorised access or alteration of personal data (for example a result link sent to the wrong group, a stolen laptop with a signed-in session, a leaked server key).

**First hour**
1. Write down what happened, when it was found, and who found it. Keep a log from now on.
2. **Stop it:** switch off the affected result links in Records, revoke sessions, rotate the leaked secret (`JWT_SECRET`, `FILE_URL_SECRET`, API keys), take the service offline if needed.
3. Tell [INCIDENT LEAD NAME, PHONE].

**Same day**
4. Find out what data and whose (which institutions, how many students, papers or only marks, any children).
5. Tell the affected institution(s) in writing within [24] hours (the Controller decides what to tell students).
6. Decide with the DPO whether it is likely to harm people. If so, notify the **NCSA** within the legal deadline [CONFIRM: 72 hours from awareness] using [NCSA CONTACT / FORM], and tell affected people without undue delay.

**After**
7. Fix the cause, test the fix, and record lessons learned.
8. Keep the incident record (what, when, who, what was done) for [PERIOD].
