# AgentBus wake: bounded and restart-safe (issuedb #1)

EARS SPEC:
- R1. When the extension restarts or is re-instantiated for an agent, the wake shall not hand the session any message it already handed or skipped for that agent. 0 re-injections.
- R2. When unread mail beyond the wake cursor numbers more than 20, the wake shall inject nothing. It shall show the human one notification with the count and advance the cursor past those messages.
- R3. When new unread mail numbers between 1 and 20, the wake shall hand at most 5 messages per wake, oldest first.
- R4. A wake shall contain the trust instructions once, plus one line per message. A 5-message wake shall be <= 1,500 characters with 80-character senders and 120-character subjects.
- R5. The wake shall inject at most 12 times in any rolling 60 minutes per agent, across processes. If the limit is reached, then the wake shall hold the mail and notify the human once.
- R6. While the session is busy, the wake shall not inject. It shall notify at most once per new highest agent_seq.
- R7. If two sessions with the same identity poll at the same time, then exactly one shall hand over a given message.
- R8. If the wake state file is missing or corrupt, then the wake shall treat the cursor as 0, warn the human once, and rewrite a valid file.
- R9. Where AGENTBUS_WAKE=off is set, the extension shall never poll or inject. Tools and /bus keep working.
- R10. turn_end shall poll the CLI at most once per 10 s.
- R11. If writing the cursor fails, then the wake shall not inject. At-most-once handover: persist first, then inject.

TECHNICAL PROBLEMS:
1. At-most-once delivery of a notification across process restarts (R1, R11).
2. Admission control on an unbounded inbound stream (R2, R3, R5).
3. Mutual exclusion between sibling processes (R7).
4. Prompt size (R4).

SOLUTION DOMAINS:
- Messaging consumer offsets: a durable cursor on a monotonic sequence (Kafka consumer offset, IMAP UID). Concept: persisted high-water mark on agent_seq, using the CLI's own --cursor.
- Rate limiting: a sliding-window log.
- Exclusive create file lock with stale-lock recovery (O_CREAT|O_EXCL).

ALTERNATIVES:
- Dedupe: persisted agent_seq cursor [CHOSEN] vs persisted set of delivery ids [REJECTED: unbounded growth, needs pruning against a paged unread list, and ids beyond the first page reappear when earlier mail is acked] vs marking mail read on handover [REJECTED: destroys the unread signal humans and /bus rely on].
- Backlog: skip-and-notify above 20 [CHOSEN] vs drain 5 per wake [REJECTED: 500 messages make 100 turns, the reported failure].
- Lock: openSync(path, "wx") lock file with a 180 s stale timeout [CHOSEN] vs no lock [REJECTED: fails R7, and duplicate alice-b3394d sessions were observed live].

IMPLEMENTATION NOTE:
- worker.ts was already 863 lines, above the 550-line house cap. The new wake state, lock, rate window and digest live in wake.ts so worker.ts does not grow.
- The digest truncates senders to 60 characters and subjects to 100. With the planned 80/120 widths a 5-message digest measures about 1,620 characters and fails R4; at 60/100 it measures 1,395 with 80-character senders and 120-character subjects.
- A failure to create the lock file (other than "already held") counts as a wake-state write failure under R11: the wake skips and reports it. The error notification is shown once per failure streak and re-arms after the next successful write.
- /bus advances the wake cursor past the messages it hands over, inside the same lock, so the poller does not offer them again.
