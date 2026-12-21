<!--
The prompt for a session's banner picture, sent to an image generator once the story is written.
verify.py fills it in from the finished story and saves it as the session's story/image-prompt.md:
  {{TITLE}}       the story's title (its "# " line)
  {{SUMMARY}}     the High level summary (or the start of The story, or of the first section, when the template has none)
  {{CHARACTERS}}  the party, e.g. "Sparrow, a half-elf female Rogue 5" (from the Foundry sheets)
Comments like this one are left out. A campaign can have its own on the Console's Campaigns tab.
-->
A wide banner illustration, about three times as wide as it is tall, for a chapter of a high-fantasy campaign chronicle titled "{{TITLE}}".

Show the most striking moment of this chapter: {{SUMMARY}}

The adventurers: {{CHARACTERS}}. Show them as small figures in the scene, seen from behind or at a distance, so no faces need to match anyone.

Style: rich painterly fantasy art, dramatic light, a cinematic wide composition with depth, and a muted palette with one strong accent color.

Leave out any text, letters, captions, logos, borders, frames, watermarks, dice, game tokens, maps with grids, and modern objects.
