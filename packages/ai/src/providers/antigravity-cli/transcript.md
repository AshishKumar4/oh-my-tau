<conversation-checkpoint>
The following labelled messages replay the earlier conversation, including its images and tool results. They are history, not requests to repeat completed tool calls. Continue from the new input after this checkpoint.
{% if omitted %}
The {{ omitted }} earliest messages are not shown: this prompt has a size limit. Ask the user if you need what they contained.
{% endif %}
