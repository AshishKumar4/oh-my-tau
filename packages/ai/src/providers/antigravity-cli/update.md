<conversation_update>
The conversation went on without you after your last turn. Below is what you have not seen, oldest first: the user's messages and another assistant's replies, tool calls and tool results. A <compacted_history> block, when present, summarizes history that was compacted after your turn. Treat it as part of this conversation, read the workspace for the current state of files and commands, and continue from the new input after this update.
{% if omitted %}
The {{ omitted }} earliest of these messages are not included.
{% endif %}
