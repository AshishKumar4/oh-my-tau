<handoff>
You are continuing a conversation the user had with another assistant. Below is that conversation's text: the user's messages and the assistant's replies, without tool calls, tool results or reasoning. Use it as background; read the workspace for the current state of files and commands. Continue from the new input after this handoff.
{% if omitted %}
The {{ omitted }} earliest messages are not included. Ask the user if you need what they contained.
{% endif %}
{{ messages }}
</handoff>
