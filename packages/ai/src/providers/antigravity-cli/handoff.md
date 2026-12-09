<handoff>
This conversation continues earlier work with the user. Below is the earlier conversation's text: the user's messages and the replies, without tool calls, tool results or reasoning. A <compacted_history> block, when present, summarizes the oldest part. Use it as background; read the workspace for the current state of files and commands. Continue from the new input after this handoff.
{% if omitted %}
The {{ omitted }} earliest messages are not included. Ask the user if you need what they contained.
{% endif %}
{{ messages }}
</handoff>
