<script setup lang="ts">
import { ref, watch } from 'vue';
import type { AnnotationRecord } from '../types';

const props = defineProps<{
  annotation: AnnotationRecord | null;
}>();

const emit = defineEmits<{
  (e: 'close'): void;
  (e: 'reply-annotate', imageUrl: string): void;
}>();

const showOriginal = ref(false);

watch(
  () => props.annotation?.id,
  () => {
    showOriginal.value = false;
  }
);

function formatTime(ts: number): string {
  return new Date(ts).toLocaleTimeString('zh-CN', { hour12: false });
}
</script>

<template>
  <transition name="fade-scale">
    <div v-if="annotation" class="ann-overlay" role="dialog" aria-modal="true">
      <div class="ann-card">
        <div class="ann-header">
          <div class="ann-title-wrap">
            <span class="ann-pill">{{ annotation.authorRole === 'mobile' ? '现场标注' : '指挥标注' }}</span>
            <strong>{{ annotation.title }}</strong>
            <span class="ann-time">{{ formatTime(annotation.createdAt) }}</span>
          </div>
          <div class="ann-actions">
            <button
              v-if="annotation.baseImageUrl"
              class="ann-btn ghost"
              type="button"
              @click="showOriginal = !showOriginal"
            >
              {{ showOriginal ? '看标注图' : '看原图' }}
            </button>
            <button
              class="ann-btn reply"
              type="button"
              @click="emit('reply-annotate', annotation.imageUrl)"
            >
              继续标注
            </button>
            <button class="ann-btn primary" type="button" @click="emit('close')">
              知道了
            </button>
          </div>
        </div>

        <div class="ann-image-wrap">
          <img
            :src="showOriginal && annotation.baseImageUrl ? annotation.baseImageUrl : annotation.imageUrl"
            alt="指挥端标注画面"
            class="ann-image"
          />
        </div>

        <div v-if="annotation.textNote" class="ann-note">
          <span class="ann-note-label">指挥说明</span>
          <p>{{ annotation.textNote }}</p>
        </div>
      </div>
    </div>
  </transition>
</template>

<style scoped>
.ann-overlay {
  position: fixed;
  inset: 0;
  z-index: 60;
  background: rgba(5, 9, 14, 0.86);
  backdrop-filter: blur(8px);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 16px;
}

.ann-card {
  width: 100%;
  max-width: 560px;
  max-height: 90vh;
  background: #121a24;
  border: 1px solid #f59e0b88;
  border-radius: 16px;
  overflow: hidden;
  display: flex;
  flex-direction: column;
  box-shadow: 0 20px 50px rgba(0, 0, 0, 0.6);
}

.ann-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 12px 14px;
  border-bottom: 1px solid #243244;
  flex-wrap: wrap;
}

.ann-title-wrap {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 14px;
  color: #f3f6fb;
}

.ann-pill {
  background: #f59e0b;
  color: #111827;
  font-size: 11px;
  font-weight: 700;
  padding: 2px 7px;
  border-radius: 999px;
}

.ann-time {
  color: #8ba0b8;
  font-size: 12px;
  font-variant-numeric: tabular-nums;
}

.ann-actions {
  display: flex;
  gap: 8px;
}

.ann-btn {
  border: 0;
  border-radius: 10px;
  padding: 7px 12px;
  font-size: 13px;
  font-weight: 600;
  cursor: pointer;
}

.ann-btn.ghost {
  background: #1e2b3c;
  color: #dbe7f5;
}

.ann-btn.reply {
  background: #0ea5e9;
  color: #fff;
}

.ann-btn.primary {
  background: #f59e0b;
  color: #0b1017;
}

.ann-image-wrap {
  background: #060a0f;
  flex: 1;
  min-height: 180px;
  display: flex;
  align-items: center;
  justify-content: center;
  overflow: auto;
}

.ann-image {
  max-width: 100%;
  max-height: 62vh;
  display: block;
  object-fit: contain;
}

.ann-note {
  padding: 12px 14px;
  border-top: 1px solid #243244;
  background: #16202d;
}

.ann-note-label {
  display: inline-block;
  font-size: 11px;
  color: #f59e0b;
  font-weight: 700;
  margin-bottom: 4px;
}

.ann-note p {
  margin: 0;
  color: #f3f6fb;
  font-size: 14px;
  line-height: 1.5;
}

.fade-scale-enter-active,
.fade-scale-leave-active {
  transition: opacity 0.2s ease, transform 0.2s ease;
}

.fade-scale-enter-from,
.fade-scale-leave-to {
  opacity: 0;
  transform: scale(0.96);
}
</style>
