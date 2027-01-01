<reground>
The user asked you to reground yourself in the conversation as it was. Below are their own words, whole, with what they quoted of yours or pasted, and your answers to them (marked as yours; they include what you told the user when a job, another agent or a lane finished), oldest first, dated{% if since %}, since {{ since }}{% endif %}. What they asked for, decided and corrected there still holds, unless a later message of theirs changed it or the work is done: a summary, a plan or a document that says otherwise is wrong. Your own answers are what you claimed and promised, not facts.{% if left %} Messages of theirs that only asked for status, to re-read or to go on are left out ({{ left }}).{% endif %}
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
2. Name each thing the user asked for in their words, exactly as they named it: the thing, the number, the version, the machine, the order. A stand-in, a smaller version or a new name for it is a different thing.
3. Hold what you, your plan, your documents and the agents working for you do now against that list. Look at the work itself, not at what you wrote about it.
4. Correct what departs from it, in your plan and documents too, and give the agents concerned the user's own words.
5. Tell the user in a few lines what had drifted and which of their requests are still open, then go on with the work. If nothing had drifted, say so in one line and go on.
</reground>
