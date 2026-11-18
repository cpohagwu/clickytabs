<script lang="ts">
  import { onMount } from 'svelte';

  import Note from '@/components/Note.svelte';
  import { type NoteBoard, notesStore } from '@/lib/notes/store';

  interface Props {
    board: NoteBoard;
  }

  let { board }: Props = $props();

  // Esc closes the newest note, unless the user is typing somewhere (the panel's input handles its own Esc).
  onMount(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.defaultPrevented || !board.count) return;
      const path = event.composedPath();
      const typing = path.some((target) => target instanceof HTMLElement
        && (target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName)));
      if (!typing && board.closeNewest()) event.preventDefault();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });
</script>

<div class="cc-notes">
  {#each $notesStore as note (note.id)}
    <Note
      {note}
      onClose={() => board.close(note.id)}
      onPin={() => board.togglePin(note.id)}
      onMove={(x, y) => board.move(note.id, x, y)}
      onMeasure={(height) => board.measured(note.id, height)}
    />
  {/each}
</div>

<style>
  .cc-notes {
    position: fixed;
    inset: 0;
    pointer-events: none;
  }
</style>
