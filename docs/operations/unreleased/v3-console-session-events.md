The console can now send messages, answer pending inputs and cancel runs through
v3. As in v2, replies preserve the supplied run actor.
Session events support server-sent events with `Accept: text/event-stream`.
Use `follow=1` to keep listening between runs and `Last-Event-ID` to resume.
