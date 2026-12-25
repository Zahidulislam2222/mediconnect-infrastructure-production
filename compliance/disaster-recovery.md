# Disaster recovery

Reviewed 2026-12-25. What protects the data today, what to do when something is lost, and what has not been exercised yet. The targets for data loss and time are owned by [reliability](../docs/RELIABILITY.md#disaster-recovery-objectives).

## What protects the data

| Data | Protection, read from the live system on 2026-12-25 | Gap |
|---|---|---|
| Records, US and EU | Point-in-time recovery on 50 of 51 US tables and all 50 EU tables: any moment of the last 35 days | A restore has not been exercised. The one table without it holds locks of the infrastructure tool, no personal data |
| Files, scans, recordings | Older versions are kept in both regions | A restore has not been exercised |
| Sign-in accounts | Kept by the identity service | No export of accounts; people would set a new password after a total loss |
| Service versions | The version before has a tag and can take over; the source of every version is on GitHub | Container images are rebuilt from the source |
| Settings and permissions | Terraform definitions and a private copy | Live state and definitions are compared by hand |
| Articles and media | Backup, restore and upgrade rehearsed on a copy | Not run on the server |
| Website | Every release is kept with its file list | None |
| US backup plan | One plan with its own vault | No such plan in the EU |

## What to do

| Case | First action | Then |
|---|---|---|
| A new version is faulty | Send visitors to the version before by its tag, first the region that is affected | Check sign-in, booking and chat; write the case down |
| One service does not start | Read its log, compare its settings with the version before, return | Repeat the release after the fix |
| Wrong or lost records | Stop the function that writes, restore the table to a new name at the last good minute | Compare, apply erasures made since then again, copy back only what is missing |
| Lost or changed file | Bring back the earlier version of the object | Check the record that points to it |
| A cloud region is down | Say so on the status channel; people of that region wait. Their data does not move to the other region | Check records, payments and messages when it returns |
| Chat announcements fail | Nothing is lost: messages are stored and pages read them | [The chat connection](../docs/OPERATIONS.md#the-chat-connection) |
| A key or password leaks | Replace it at its issuer, test that the old one is refused | [Incident procedure](incident-and-breach-response.md) |
| The whole platform is lost | Rebuild from source and definitions in an empty account, then restore records and files | Region by region, sign-in first |

The commands are in [operations](../docs/OPERATIONS.md). Restores create new tables and cost money, so the operator starts them.

Health records of EU accounts are never sent to the US as a replacement, and the other way round. A second location inside the same legal area is part of the [capacity plan](../docs/SCALABILITY.md).

## Exercises

| Exercise | How often | Result so far |
|---|---|---|
| Return to the version before | Every quarter | Used in releases; the way back is prepared each time |
| Restore of one records table to a new name | Every quarter | Not yet |
| Restore of files and of the content system on the server | Every quarter | Not yet; content system on a local copy only |
| Loss of a region | Every year | Not yet |
| Complete rebuild | Every year | Not yet |

Write down the start, the end, the last record that came back, who did it and what will change. A target counts only after a measured exercise.
