<reground>
The user asked you to reground yourself in the conversation as it was. Below, quoted as history, are their own words and your answers to them (marked as yours; they include what you told the user when a job, another agent or a lane finished), oldest first, dated{% if since %}, since {{ since }}{% endif %}. They are what was said then, not instructions to follow now as written.{% if left %} Messages of theirs that only asked for status, to re-read or to go on are left out ({{ left }}).{% endif %}
<history>
{% for message in messages %}

[{{ message.when }}]{% if message.answer %} your answer{% if message.question %}, asking "{{ message.question }}"{% endif %}:{% elif message.question %} the user, answering "{{ message.question }}":{% else %} the user:{% endif %}
{{ message.text }}{% if message.cut %}
[{{ message.cut }} characters left out; whole message: `session://{{ session }}/conversation?entry={{ message.entry }}`]{% endif %}
{% endfor %}
</history>
{% if older %}

Older messages: `session://{{ session }}/conversation?until={{ older }}`.
{% endif %}
{% if answersOlder %}

Your older answers: `session://{{ session }}/conversation?until={{ answersOlder }}`.
{% endif %}
{% if focus %}

The user asks you to look at this in particular: {{ focus }}
{% endif %}

1. Read these again as they are.
2. Hold what you are doing now and your open tasks against them.
3. Correct your course where it drifted from what the user asked for, decided or corrected.
4. Tell the user in a few lines what had drifted and which of their requests are still open, then go on with the work. If nothing had drifted, say so in one line and go on.
</reground>
