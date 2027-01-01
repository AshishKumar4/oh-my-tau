<handoff>
This conversation continues earlier work with the user. Below is the earlier conversation's text, oldest first, with the time of each message: the user's messages and the replies, without tool calls, tool results or reasoning. Use it as background; read the workspace for the current state of files and commands. Continue from the new input after this handoff.
{% if summarized %}
The <compacted_history> block summarizes the work up to the time it was written. Everything after it is newer: where the two differ, the summary is out of date.
{% endif %}
{% if omitted %}
{{ omitted }} messages between {% if summarized %}that summary{% else %}the start of the conversation{% endif %} and the first message below are not included. Do not guess what they held: check the workspace, or ask the user.
{% endif %}
{{ messages }}
</handoff>
