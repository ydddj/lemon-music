<template>
  <div
    ref="radioPageRef"
    class="radio-page"
    :class="{
      'is-page-fullscreen': pageFullscreen,
      'is-screen-fullscreen': screenFullscreen,
    }"
  >
    <div class="page-glow" aria-hidden="true" />

    <header
      class="rx-header"
      :class="{ 'is-fs-compact': pageFullscreen || screenFullscreen }"
    >
      <button type="button" class="brand" @click="viewTab = 'radio'">
        <span class="brand-mark" aria-hidden="true">
          <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M5 8.5 12.5 4l1.8 3.2"/>
            <rect x="2.5" y="9" width="19" height="11.5" rx="2.2"/>
            <circle cx="8.2" cy="14.8" r="2.4"/>
            <path d="M13.5 12.5h5M13.5 15h5M13.5 17.5h3.5"/>
          </svg>
        </span>
        <span class="brand-copy">
          <span class="brand-cn">柠檬电台</span>
          <span class="brand-en">Lemon Radio</span>
        </span>
      </button>

      <nav class="pill-nav" aria-label="电台导航">
        <button
          type="button"
          class="pill"
          :class="{ active: viewTab === 'radio' }"
          @click="viewTab = 'radio'"
        >柠檬电台</button>
        <button
          type="button"
          class="pill"
          :class="{ active: viewTab === 'mine' }"
          @click="viewTab = 'mine'"
        >我的电台</button>
        <button
          v-if="pluginFlags.radioPublicCatalog"
          type="button"
          class="pill"
          :class="{ active: viewTab === 'directory' }"
          @click="viewTab = 'directory'"
        >公共目录</button>
      </nav>

      <div class="header-meta">
        <div
          class="signal-pill desktop-only"
          :class="{ live: liveOnAir, buffering: radioBuffering }"
        >
          <span class="dot" :class="liveOnAir ? 'green' : (radioBuffering ? 'buf' : '')" />
          {{ liveOnAir ? '信号良好' : (radioBuffering ? '调谐中' : '待机') }}
        </div>
        <div class="clock-block">
          <p class="clock">{{ clockText }}</p>
          <p class="clock-label">Local time</p>
        </div>
        <div class="fs-actions" role="group" aria-label="全屏">
          <button
            type="button"
            class="fs-chip"
            title="网页全屏"
            aria-label="网页全屏"
            @click="togglePageFullscreen"
          >
            <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
              <path d="M8 3H5a2 2 0 0 0-2 2v3"/><path d="M16 3h3a2 2 0 0 1 2 2v3"/>
              <path d="M8 21H5a2 2 0 0 1-2-2v-3"/><path d="M16 21h3a2 2 0 0 0 2-2v-3"/>
            </svg>
          </button>
          <button
            type="button"
            class="fs-chip"
            title="屏幕全屏"
            aria-label="屏幕全屏"
            @click="toggleScreenFullscreen"
          >
            <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
              <polyline points="15 3 21 3 21 9"/><polyline points="9 21 3 21 3 15"/>
              <line x1="21" y1="3" x2="14" y2="10"/><line x1="3" y1="21" x2="10" y2="14"/>
            </svg>
          </button>
        </div>
        <button type="button" class="back-chip" @click="goBack">返回</button>
      </div>
    </header>

    <!-- 全屏时保留 Tab 切换，角落只留全屏控制 -->
    <div
      v-if="pageFullscreen || screenFullscreen"
      class="fs-float"
      role="group"
      aria-label="全屏控制"
    >
      <button
        type="button"
        class="fs-float-btn"
        :class="{ active: screenFullscreen }"
        :title="screenFullscreen ? '退出屏幕全屏' : '屏幕全屏'"
        @click="toggleScreenFullscreen"
      >
        <svg v-if="!screenFullscreen" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
          <polyline points="15 3 21 3 21 9"/><polyline points="9 21 3 21 3 15"/>
          <line x1="21" y1="3" x2="14" y2="10"/><line x1="3" y1="21" x2="10" y2="14"/>
        </svg>
        <svg v-else viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
          <polyline points="4 14 10 14 10 20"/><polyline points="20 10 14 10 14 4"/>
          <line x1="14" y1="10" x2="21" y2="3"/><line x1="3" y1="21" x2="10" y2="14"/>
        </svg>
      </button>
      <button
        type="button"
        class="fs-float-btn"
        title="退出全屏"
        @click="exitAnyFullscreen"
      >
        <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.2" aria-hidden="true">
          <line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>
        </svg>
      </button>
    </div>

    <main class="rx-main">
      <p v-if="toast" class="page-toast" :class="toast.type">{{ toast.text }}</p>
      <p v-if="error && !showAddModal && !editDraft" class="page-toast err">{{ error }}</p>

      <!-- —— 收音机主页 —— -->
      <template v-if="viewTab === 'radio'">
        <section class="hero">
          <div class="hero-copy">
            <div class="eyebrow">
              <span class="eyebrow-line" />
              <p>Radio receiver / No. 01</p>
            </div>
            <h1 class="hero-title">
              把频道调到，<br />
              <em>属于今晚的声音。</em>
            </h1>
            <p class="hero-lead">
              一台放在桌角的网络收音机。转动刻度，让城市民谣、旧唱片与深夜人声在同一个房间里慢慢抵达。
            </p>
          </div>
          <div class="hero-stats">
            <div>
              <p class="stat-num">{{ String(stations.length).padStart(2, '0') }}</p>
              <p class="stat-label">个收藏频道</p>
            </div>
            <div>
              <p class="stat-num accent">
                <span class="live-dot" :class="{ on: liveOnAir }" />
                {{ liveOnAir ? 'LIVE' : (radioBuffering ? 'BUF' : '—') }}
              </p>
              <p class="stat-label">{{ statusLabel }}</p>
            </div>
            <div class="desktop-only">
              <p class="stat-num">全球</p>
              <p class="stat-label">公共频道</p>
            </div>
          </div>
        </section>

        <section class="receiver-grid">
          <div class="device-wrap">
            <div class="device-shadow" aria-hidden="true" />
            <div class="device-chassis">
              <div class="device-foot left" aria-hidden="true" />
              <div class="device-foot right" aria-hidden="true" />
              <div class="device-face">
                <div class="device-grain" aria-hidden="true" />
                <div class="device-top">
                  <div class="device-brand">
                    <span class="mini-knob" aria-hidden="true">
                      <svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor">
                        <circle cx="12" cy="12" r="2"/><path fill="none" stroke="currentColor" stroke-width="2" d="M4.9 19.1C1 15.2 1 8.8 4.9 4.9M19.1 4.9C23 8.8 23 15.1 19.1 19"/>
                      </svg>
                    </span>
                    <div>
                      <p class="device-brand-en">Lemon Radio</p>
                      <p class="device-model">MODEL R-01 / HI-FI</p>
                    </div>
                  </div>
                  <div class="on-air-tag" :class="{ live: liveOnAir, buffering: radioBuffering }">
                    <span class="dot" />
                    {{ radioBuffering ? 'Buffering' : (liveOnAir ? 'On air' : 'Standby') }}
                  </div>
                </div>

                <div class="device-body">
                  <div class="speaker">
                    <div class="speaker-frame">
                      <div class="speaker-mesh" />
                      <span class="speaker-badge">Full range</span>
                      <div class="speaker-foot">
                        <p>LEMON</p>
                        <span>High fidelity · 6Ω</span>
                      </div>
                    </div>
                    <div class="stay-chip">
                      <span class="dot" />
                      柠檬电台 · CH {{ tuneLabel }}
                    </div>
                  </div>

                  <div class="controls">
                    <div
                      class="lcd"
                      :class="{
                        on: !!activeStation || radioBuffering,
                        buffering: radioBuffering,
                        metering: liveOnAir || radioBuffering,
                      }"
                    >
                      <div class="lcd-scan" aria-hidden="true" />
                      <div class="lcd-top">
                        <span class="lcd-ch">CH {{ tuneLabel }}</span>
                        <span v-if="radioBuffering" class="lcd-mode buf">调谐</span>
                        <span v-else-if="liveOnAir" class="lcd-mode live">LIVE</span>
                        <span v-else class="lcd-mode">{{ isPaused && isLiveRadioPlaying() ? 'PAUSED' : 'READY' }}</span>
                      </div>
                      <div class="lcd-mid">
                        <p class="lcd-title">{{ lcdTitle }}</p>
                        <p
                          v-if="radioBuffering"
                          class="lcd-tune"
                          aria-live="polite"
                        >
                          调谐中<span class="lcd-tune-dots" aria-hidden="true"><i /><i /><i /></span>
                        </p>
                      </div>
                      <div class="lcd-bottom">
                        <span class="lcd-freq">{{ sourceLabel }}</span>
                        <div class="signal-bars lcd-bars" aria-hidden="true">
                          <i
                            v-for="n in 12"
                            :key="'lcd-' + n"
                            :style="{ height: lcdMeterHeights[n - 1] + '%' }"
                          />
                        </div>
                      </div>
                    </div>

                    <div class="slider-block">
                      <div class="slider-head">
                        <span>选台</span>
                        <span class="slider-val">{{ tuneLabel }}</span>
                      </div>
                      <div class="slider-track-wrap">
                        <input
                          class="phys-slider"
                          type="range"
                          min="0"
                          :max="Math.max(0, tuneMax)"
                          step="1"
                          :value="tuneIndex"
                          :disabled="!stations.length"
                          @input="onTuneInput"
                        />
                        <div class="slider-ticks" aria-hidden="true">
                          <i /><i /><i /><i /><i /><i />
                        </div>
                      </div>
                    </div>

                    <div class="slider-block">
                      <div class="slider-head">
                        <span>音量</span>
                        <span class="slider-val">{{ volumePct }}%</span>
                      </div>
                      <div class="slider-track-wrap vol">
                        <input
                          class="phys-slider vol"
                          type="range"
                          min="0"
                          max="100"
                          step="1"
                          :value="volumePct"
                          @input="onVolumeInput"
                        />
                      </div>
                    </div>

                    <div class="phys-keys">
                      <button type="button" class="phys-key" title="上一台" aria-label="上一台" :disabled="!stations.length" @click="onPrev">
                        <svg viewBox="0 0 24 24" width="26" height="26" fill="currentColor" aria-hidden="true"><path d="M7 5.5v13H5v-13h2zm2.2 6.5 9.3 5.7V6.3L9.2 12z"/></svg>
                      </button>
                      <button
                        type="button"
                        class="phys-key primary"
                        :class="{ active: liveOnAir, buffering: radioBuffering }"
                        :title="radioBuffering ? '缓冲中…' : (isPaused || !activeStation ? '播放' : '暂停')"
                        :aria-label="radioBuffering ? '缓冲中' : (isPaused || !activeStation ? '播放' : '暂停')"
                        @click="onTogglePlay"
                      >
                        <span v-if="radioBuffering" class="phys-spin" aria-hidden="true" />
                        <svg v-else-if="isPaused || !liveOnAir" class="icon-play" viewBox="0 0 24 24" width="28" height="28" fill="currentColor" aria-hidden="true"><path d="M9 5.8v12.4L18.5 12 9 5.8z"/></svg>
                        <svg v-else viewBox="0 0 24 24" width="26" height="26" fill="currentColor" aria-hidden="true"><rect x="6.5" y="5" width="3.8" height="14" rx="1"/><rect x="13.7" y="5" width="3.8" height="14" rx="1"/></svg>
                      </button>
                      <button type="button" class="phys-key" title="下一台" aria-label="下一台" :disabled="!stations.length" @click="onNext">
                        <svg viewBox="0 0 24 24" width="26" height="26" fill="currentColor" aria-hidden="true"><path d="M5.5 17.7 14.8 12 5.5 6.3v11.4zM16.5 5.5v13H18.5v-13h-2z"/></svg>
                      </button>
                      <button type="button" class="phys-key" title="我的列表" aria-label="我的列表" @click="viewTab = 'mine'">
                        <svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M7 8h10M7 12h10M7 16h6"/></svg>
                      </button>
                    </div>
                  </div>
                </div>

                <div class="device-bottom">
                  <span>Analog feel · Digital signal</span>
                  <span><i class="dot green" />Stereo · 44.1 kHz</span>
                </div>
              </div>
            </div>
          </div>

          <aside class="info-panel">
            <div class="info-head">
              <div class="info-brand">
                <div class="info-avatar">
                  <img
                    v-if="activeStation?.favicon || activeCover"
                    :src="coverSrc(activeStation?.favicon || activeCover)"
                    alt=""
                    @error="onImgError"
                  />
                  <template v-else>
                    <p class="avatar-code">{{ channelCode }}</p>
                    <span>Channel</span>
                  </template>
                </div>
                <div class="info-copy">
                  <p class="info-live">
                    <span class="dot" :class="{ on: liveOnAir }" />
                    正在收听 · {{ statusLabel }}
                  </p>
                  <h2>{{ activeStation?.name || '未选择电台' }}</h2>
                  <p class="info-meta">{{ activeStation?.tags || (activeStation ? '网络直播流' : '收藏或搜索电台后播放') }}</p>
                </div>
              </div>
            </div>

            <div class="info-divider">
              <p>电台信息</p>
              <div class="info-divider-actions">
                <button
                  v-if="canFavoriteActive"
                  type="button"
                  class="info-fav-btn"
                  :class="{ on: activeIsSaved }"
                  :title="activeIsSaved ? '取消收藏' : '收藏到我的电台'"
                  :aria-label="activeIsSaved ? '取消收藏' : '收藏到我的电台'"
                  :disabled="infoFavBusy"
                  @click="onToggleInfoFavorite"
                >
                  <FavoriteIcon class="info-fav-icon" :size="18" :active="activeIsSaved" />
                </button>
                <span class="status-chip" :class="{ live: liveOnAir, buffering: radioBuffering }">
                  <span class="dot" />
                  {{ statusLabel }}
                </span>
              </div>
            </div>

            <div class="info-grid">
              <div class="info-cell">
                <p class="k">来源</p>
                <p class="v">{{ sourceLabel }}</p>
              </div>
              <div class="info-cell">
                <p class="k">类型</p>
                <p class="v">{{ tagChips(activeStation?.tags, 2).join(' / ') || '直播流' }}</p>
              </div>
              <div class="info-cell">
                <p class="k">收藏</p>
                <p class="v">{{ stations.length }} 台</p>
              </div>
              <div class="info-cell">
                <p class="k">状态</p>
                <p class="v" :class="{ live: liveOnAir, buffering: radioBuffering }">
                  <span class="dot" :class="{ on: liveOnAir }" />
                  {{ statusLabel }}
                </p>
              </div>
            </div>

            <div v-if="tagList.length" class="tag-row">
              <span v-for="t in tagList" :key="t" class="tag-chip">{{ t }}</span>
            </div>

            <a
              v-if="activeStation?.homepage"
              class="homepage-link"
              :href="activeStation.homepage"
              target="_blank"
              rel="noopener"
            >打开电台主页 →</a>

            <div class="signal-card">
              <div class="signal-card-head">
                <p><span class="dot" />Live signal</p>
                <span>MP3 · 44.1 kHz</span>
              </div>
              <div class="signal-bars tall" aria-hidden="true">
                <i
                  v-for="n in 28"
                  :key="'info-' + n"
                  :style="{ height: signalHeights[n - 1] + '%' }"
                />
              </div>
              <div class="signal-card-foot">
                <span>信号来源 · Lemon Net</span>
                <span><i class="dot" />实时信号</span>
              </div>
            </div>
          </aside>
        </section>

        <section class="home-lower">
          <div class="mine-preview">
            <div class="section-head">
              <div>
                <p class="eyebrow-sm">Personal collection</p>
                <h2 class="section-title">
                  我的电台
                  <span>{{ stations.length }} 个收藏</span>
                </h2>
              </div>
              <button type="button" class="ghost-link" @click="viewTab = 'mine'">
                管理收藏 →
              </button>
            </div>

            <div v-if="loadingStations" class="empty-inline">加载中…</div>
            <div v-else-if="!stations.length" class="empty-inline">
              还没有收藏电台，去公共目录搜一台，或点下方添加。
            </div>
            <div v-else class="preview-scroll" role="region" aria-label="我的电台收藏列表">
              <div class="preview-list">
                <button
                  v-for="st in stations"
                  :key="st.id"
                  type="button"
                  class="preview-row"
                  :class="{ playing: isPlayingStation(st) || isBufferingStation(st) }"
                  @click="onPlay(st)"
                >
                  <span class="preview-cover" :style="coverGradient(st)">
                    <img v-if="st.favicon" :src="coverSrc(st.favicon)" alt="" @error="onImgError" />
                    <span v-else>CH</span>
                  </span>
                  <span class="preview-copy">
                    <span class="preview-name">{{ st.name }}</span>
                    <span class="preview-meta">
                      <i class="dot" />
                      {{ tagChips(st.tags, 1)[0] || (st.source === 'radio-browser' ? '公共目录' : '自定义') }}
                      <template v-if="isBufferingStation(st)"> · 缓冲中</template>
                      <template v-else-if="isPlayingStation(st) && !isPaused"> · 直播中</template>
                    </span>
                  </span>
                  <span class="preview-play" aria-hidden="true">▶</span>
                </button>
              </div>
            </div>
          </div>

          <button
            v-if="pluginFlags.radioPublicCatalog"
            type="button"
            class="dir-cta"
            @click="viewTab = 'directory'"
          >
            <div class="dir-cta-rings" aria-hidden="true" />
            <div class="dir-cta-top">
              <p>Public directory</p>
              <span>全球公共频道</span>
            </div>
            <h2>去公共目录，<br />遇见一个陌生的声音。</h2>
            <p class="dir-cta-lead">从城市夜晚到自然声景，按心情找到今晚还没听过的频道。</p>
            <div class="dir-cta-tags">
              <span>城市夜晚</span><span>专注工作</span><span>自然声景</span>
            </div>
            <div class="dir-cta-foot">
              <div class="mini-bars" aria-hidden="true">
                <i /><i /><i /><i /><i /><i /><i /><i />
              </div>
              <span>打开公共目录 →</span>
            </div>
          </button>
        </section>
      </template>

      <!-- —— 我的电台 —— -->
      <template v-else-if="viewTab === 'mine'">
        <section class="tab-hero">
          <div>
            <div class="eyebrow">
              <span class="eyebrow-line" />
              <p>Your frequency shelf</p>
            </div>
            <h1 class="tab-title">我的电台</h1>
            <p class="hero-lead">
              把喜欢的声音收进一个抽屉。它们不必每天被播放，但应该在需要的时候，清楚地等在那里。
            </p>
          </div>
          <div class="tab-actions">
            <button type="button" class="btn-ghost" @click="viewTab = 'radio'">← 回到柠檬电台</button>
            <button type="button" class="btn-accent" @click="openAddModal">+ 添加电台</button>
          </div>
        </section>

        <section class="mine-layout">
          <aside class="mine-side">
            <div class="side-card">
              <p class="eyebrow-sm">Collection / 2026</p>
              <div class="side-count">
                <p class="big">{{ String(stations.length).padStart(2, '0') }}</p>
                <p class="side-count-copy">
                  <span class="side-count-label">个收藏频道</span>
                  <span class="side-count-hint">随时可调频</span>
                </p>
              </div>
            </div>
          </aside>

          <div class="mine-main">
            <div class="panel">
              <div class="panel-toolbar">
                <h2 class="section-title">
                  收藏抽屉
                  <span>{{ stations.length }} 个频道</span>
                </h2>
                <div v-if="stations.length" class="panel-toolbar-actions">
                  <template v-if="mineSelectMode">
                    <button type="button" class="btn-ghost sm" @click="toggleSelectAllMine">
                      {{ allMineSelected ? '取消全选' : '全选' }}
                    </button>
                    <button
                      type="button"
                      class="btn-ghost sm danger"
                      :disabled="!selectedMineIds.size || mineBatchBusy"
                      @click="batchUnfavorite"
                    >
                      {{ mineBatchBusy ? '处理中…' : `取消收藏（${selectedMineIds.size}）` }}
                    </button>
                    <button type="button" class="btn-ghost sm" :disabled="mineBatchBusy" @click="exitMineSelectMode">
                      完成
                    </button>
                  </template>
                  <button v-else type="button" class="btn-ghost sm" @click="enterMineSelectMode">
                    批量取消
                  </button>
                </div>
              </div>

              <div v-if="loadingStations" class="empty-hint">加载中…</div>
              <div v-else-if="!stations.length" class="empty-hint dashed">
                <p class="empty-title">这个抽屉里暂时没有声音</p>
                <p>去公共目录带回一个新频道，或手动添加流地址。</p>
                <div class="empty-actions">
                  <button
                    v-if="pluginFlags.radioPublicCatalog"
                    type="button"
                    class="btn-ghost"
                    @click="viewTab = 'directory'"
                  >浏览公共目录</button>
                  <button type="button" class="btn-accent" @click="openAddModal">添加电台</button>
                </div>
              </div>
              <div v-else class="station-grid" :class="{ selecting: mineSelectMode }">
                <article
                  v-for="(st, idx) in stations"
                  :key="st.id"
                  class="station-card"
                  :class="{
                    playing: isPlayingStation(st) || isBufferingStation(st),
                    selected: selectedMineIds.has(st.id),
                  }"
                  @click="mineSelectMode ? toggleMineSelected(st.id) : undefined"
                >
                  <div class="card-art" :style="coverGradient(st)">
                    <img v-if="st.favicon" class="card-art-img" :src="coverSrc(st.favicon)" alt="" @error="onImgError" />
                    <div class="card-art-overlay">
                      <span class="ch-badge">CH.{{ String(idx + 1).padStart(2, '0') }}</span>
                      <span v-if="isBufferingStation(st)" class="live-badge buf">缓冲</span>
                      <span v-else-if="isPlayingStation(st) && !isPaused" class="live-badge">LIVE</span>
                    </div>
                    <label
                      v-if="mineSelectMode"
                      class="card-check"
                      title="选择"
                      @click.stop
                    >
                      <input
                        type="checkbox"
                        :checked="selectedMineIds.has(st.id)"
                        @change="toggleMineSelected(st.id)"
                      />
                    </label>
                    <button
                      v-if="!mineSelectMode"
                      type="button"
                      class="card-fav-btn on"
                      title="取消收藏"
                      aria-label="取消收藏"
                      @click.stop="onUnfavorite(st)"
                    >
                      <FavoriteIcon :size="16" :active="true" />
                    </button>
                  </div>
                  <div class="card-body">
                    <h3 class="card-name" :title="st.name">{{ st.name || '未命名电台' }}</h3>
                    <p class="card-category">{{ stationCategory(st) }}</p>
                    <div class="tag-row one-line" :title="tagChips(st.tags, 12).join(' · ')">
                      <template v-if="tagChips(st.tags, 8).length">
                        <span v-for="t in tagChips(st.tags, 8)" :key="t" class="tag-chip">{{ t }}</span>
                      </template>
                      <span v-else class="tag-chip muted">暂无标签</span>
                    </div>
                    <div v-if="!mineSelectMode" class="card-actions">
                      <button type="button" class="btn-ghost sm" @click.stop="openEdit(st)">编辑</button>
                      <button type="button" class="btn-play" @click.stop="onPlay(st)">
                        <svg class="icon-play" viewBox="0 0 24 24" width="14" height="14" fill="currentColor" aria-hidden="true"><path d="M9 5.8v12.4L18.5 12 9 5.8z"/></svg>
                        播放
                      </button>
                    </div>
                  </div>
                </article>
              </div>
            </div>
          </div>
        </section>
      </template>

      <!-- —— 公共目录 —— -->
      <template v-else>
        <section class="dir-hero">
          <div class="dir-hero-rings" aria-hidden="true" />
          <div class="dir-hero-grid">
            <div>
              <div class="eyebrow light">
                <span class="eyebrow-line" />
                <p>Public directory / 2026</p>
              </div>
              <h1 class="tab-title light">公共目录</h1>
              <p class="dir-hero-lead">
                从 Radio Browser 发现公开频道。按下收藏，或者直接把陌生声音带回你的收音机。
              </p>
              <form class="dir-search" @submit.prevent="onSearch">
                <SearchInput
                  ref="dirSearchRef"
                  v-model="searchQ"
                  :history-key="SEARCH_HISTORY_KEYS.radioDirectory"
                  variant="plain"
                  placeholder="搜索台名、风格或地区"
                  enterkeyhint="search"
                  input-wrap-class="dir-search-input"
                  @select="onSearch"
                />
                <button type="submit" :disabled="searching">
                  {{ searching ? '搜索中…' : '搜索' }}
                </button>
              </form>
              <div class="dir-meta">
                <span><i class="dot gold" />本地已缓存 <strong>{{ indexCacheCount }}</strong> 个电台</span>
                <span v-if="searched && results.length">
                  <i class="dot gold" />本页 <strong>{{ localInPage }}</strong> / {{ results.length }} 条来自本地
                </span>
                <span v-else><i class="dot gold" />热门 / 国内快捷筛选</span>
              </div>
            </div>
          </div>
        </section>

        <section class="dir-section">
          <div class="dir-toolbar">
            <div class="chip-row" role="tablist" aria-label="公共目录快捷筛选">
              <button
                type="button"
                class="filter-chip"
                :class="{ active: catalogScope === 'hot' }"
                :disabled="searching"
                @click="loadCatalog('hot')"
              >热门</button>
              <button
                type="button"
                class="filter-chip"
                :class="{ active: catalogScope === 'cn' }"
                :disabled="searching"
                @click="loadCatalog('cn')"
              >国内</button>
              <button
                type="button"
                class="filter-chip"
                :class="{ active: catalogScope === 'fm' }"
                :disabled="searching"
                @click="loadCatalog('fm')"
              >FM广播</button>
            </div>
            <div class="dir-toolbar-right">
              <p class="result-count">
                找到 <strong>{{ results.length }}</strong> 个频道
                <template v-if="searched && results.length">
                  · 本地 <strong>{{ localInPage }}</strong>
                  <template v-if="remoteInPage > 0"> · 外网 {{ remoteInPage }}</template>
                </template>
              </p>
              <button
                v-if="catalogScope === 'hot' || catalogScope === 'cn' || catalogScope === 'fm'"
                type="button"
                class="filter-chip refresh"
                :disabled="searching"
                title="换一批电台"
                @click="refreshCatalog"
              >换一批</button>
            </div>
          </div>

          <p v-if="!searching && (searched || indexCacheCount > 0)" class="dir-source-hint">
            {{ resultSourceHint }}
          </p>

          <div v-if="searching" class="empty-hint">正在搜索电台…</div>
          <div v-else-if="searched && !results.length" class="empty-hint dashed">
            <p class="empty-title">没有找到对应的频道</p>
            <p>{{ catalogEmptyHint }}</p>
          </div>
          <div v-else class="station-grid dir-grid">
            <article
              v-for="item in results"
              :key="item.stationuuid || item.url"
              class="station-card dir-card"
            >
              <div class="card-art" :style="coverGradient(item)">
                <img v-if="item.favicon" class="card-art-img" :src="coverSrc(item.favicon)" alt="" @error="onImgError" />
                <div class="card-art-overlay">
                  <span class="ch-badge">{{ item.country || '公共台' }}</span>
                  <span class="live-badge">LIVE</span>
                </div>
              </div>
              <div class="card-body">
                <h3 class="card-name" :title="item.name">{{ item.name || '未命名电台' }}</h3>
                <p class="card-category">{{ publicCategory(item) }}</p>
                <div class="tag-row one-line" :title="tagChips(item.tags, 12).join(' · ')">
                  <template v-if="tagChips(item.tags, 8).length">
                    <span v-for="t in tagChips(item.tags, 8)" :key="t" class="tag-chip">{{ t }}</span>
                  </template>
                  <span v-else class="tag-chip muted">暂无标签</span>
                </div>
                <div class="card-actions">
                  <button
                    type="button"
                    class="btn-ghost sm"
                    :class="{ 'is-saved': isSavedUrl(item.url) }"
                    :disabled="savingUuid === item.stationuuid"
                    :title="isSavedUrl(item.url) ? '取消收藏' : '收藏到我的电台'"
                    :aria-label="isSavedUrl(item.url) ? '取消收藏' : '收藏到我的电台'"
                    @click="onSavePublic(item)"
                  >
                    {{ isSavedUrl(item.url) ? '已收藏' : (savingUuid === item.stationuuid ? '…' : '收藏') }}
                  </button>
                  <button type="button" class="btn-play" @click="onPlayPublic(item)">
                    <svg class="icon-play" viewBox="0 0 24 24" width="14" height="14" fill="currentColor" aria-hidden="true"><path d="M9 5.8v12.4L18.5 12 9 5.8z"/></svg>
                    播放
                  </button>
                </div>
              </div>
            </article>
          </div>
        </section>

        <section class="dir-footer-cta">
          <div>
            <p class="eyebrow-sm">From the shelf</p>
            <h2 class="section-title">把这里的声音带回你的收音机</h2>
            <p class="hero-lead">目录里的每一次收藏都会同步到我的电台，也可以自己建一个只属于你的频率。</p>
          </div>
          <div class="tab-actions">
            <button type="button" class="btn-ghost" @click="viewTab = 'mine'">查看我的收藏</button>
            <button type="button" class="btn-accent" @click="openAddModal">自建一个频道</button>
          </div>
        </section>
      </template>

      <footer class="rx-footer">
        <p>LEMON RADIO · 网络收音机 / 2026</p>
        <p>柠檬电台 · 收藏与播放由本机账号同步</p>
      </footer>
    </main>

    <!-- 底部播放坞：留在页面内 fixed，避免 Teleport 进 .app 后被手机端 column flex 挤到顶部 -->
    <div class="rx-dock">
      <div class="dock-inner">
        <div class="dock-left">
          <div class="dock-cover">
            <img
              v-if="activeStation?.favicon || activeCover"
              :src="coverSrc(activeStation?.favicon || activeCover)"
              alt=""
              @error="onImgError"
            />
            <svg v-else viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <path d="M5 8.5 12.5 4l1.8 3.2"/>
              <rect x="2.5" y="9" width="19" height="11.5" rx="2.2"/>
              <circle cx="8.2" cy="14.8" r="2.4"/>
              <path d="M13.5 12.5h5M13.5 15h5M13.5 17.5h3.5"/>
            </svg>
          </div>
          <div class="dock-copy">
            <div class="dock-status">
              <span class="dot" :class="{ on: liveOnAir, buf: radioBuffering }" />
              <span>{{ dockStatusText }}</span>
              <span v-if="liveOnAir" class="dock-live-tag">LIVE</span>
              <span v-else-if="radioBuffering" class="dock-live-tag buf">缓冲</span>
            </div>
            <p class="dock-name">
              {{ activeStation?.name || '未选择电台' }}
              <span class="dock-meta">{{ tagChips(activeStation?.tags, 1)[0] || sourceLabel }}</span>
            </p>
          </div>
        </div>

        <div class="dock-controls">
          <button type="button" class="dock-btn" title="上一台" :disabled="!stations.length" @click="onPrev">
            <svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor" aria-hidden="true"><path d="M7 5.5v13H5v-13h2zm2.2 6.5 9.3 5.7V6.3L9.2 12z"/></svg>
          </button>
          <button
            type="button"
            class="dock-btn play"
            :title="radioBuffering ? '缓冲中…' : (isPaused || !liveOnAir ? '播放' : '暂停')"
            @click="onTogglePlay"
          >
            <span v-if="radioBuffering" class="phys-spin light" aria-hidden="true" />
            <svg v-else-if="isPaused || !liveOnAir" class="icon-play" viewBox="0 0 24 24" width="20" height="20" fill="currentColor" aria-hidden="true"><path d="M9 5.8v12.4L18.5 12 9 5.8z"/></svg>
            <svg v-else viewBox="0 0 24 24" width="18" height="18" fill="currentColor" aria-hidden="true"><rect x="6.5" y="5" width="3.8" height="14" rx="1"/><rect x="13.7" y="5" width="3.8" height="14" rx="1"/></svg>
          </button>
          <button type="button" class="dock-btn" title="下一台" :disabled="!stations.length" @click="onNext">
            <svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor" aria-hidden="true"><path d="M5.5 17.7 14.8 12 5.5 6.3v11.4zM16.5 5.5v13H18.5v-13h-2z"/></svg>
          </button>
        </div>

        <div class="dock-right desktop-only">
          <div class="dock-signal">
            <div class="signal-bars sm" aria-hidden="true">
              <i
                v-for="n in 10"
                :key="'dock-' + n"
                :style="{ height: dockMeterHeights[n - 1] + '%' }"
              />
            </div>
            <span>实时信号</span>
          </div>
          <span class="dock-onair" :class="{ on: liveOnAir }">
            <i class="dot" />On air
          </span>
        </div>
      </div>
    </div>

    <Teleport to="body">
      <div v-if="showAddModal" class="edit-mask" @click.self="closeAddModal">
        <form class="edit-sheet" role="dialog" aria-modal="true" aria-label="添加电台" @submit.prevent="onAddCustom">
          <div class="edit-head">
            <div>
              <p class="eyebrow-sm">New frequency</p>
              <h3>添加电台</h3>
              <p class="edit-lead">支持直链、单台 .m3u8，或分类 .m3u / .pls 批量导入。</p>
            </div>
            <button type="button" class="icon-btn" title="关闭" aria-label="关闭" @click="closeAddModal">
              <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">
                <path d="M6 6l12 12M18 6 6 18"/>
              </svg>
            </button>
          </div>
          <div class="edit-body">
            <div class="edit-cover-block">
              <span class="edit-label">封面</span>
              <div class="edit-cover-row">
                <label class="cover-picker" title="选择封面">
                  <input
                    ref="addCoverInput"
                    type="file"
                    accept="image/jpeg,image/png,image/webp,image/gif"
                    hidden
                    @change="onAddCoverFile"
                  />
                  <img v-if="customCoverPreview" class="cover-preview" :src="customCoverPreview" alt="" />
                  <span v-else class="cover-placeholder">上传</span>
                </label>
                <div class="edit-cover-actions">
                  <input
                    v-model="customCoverUrl"
                    class="edit-input"
                    type="url"
                    placeholder="或粘贴封面图片链接"
                    autocomplete="off"
                  />
                  <button v-if="customCoverPreview" type="button" class="cover-clear" @click="clearAddCover">清除封面</button>
                </div>
              </div>
            </div>
            <label class="edit-field">
              <span class="edit-label">名称（可选）</span>
              <input v-model="customName" class="edit-input" type="text" placeholder="未填则用域名" autocomplete="off" />
            </label>
            <label class="edit-field">
              <span class="edit-label">流地址</span>
              <input
                v-model="customUrl"
                class="edit-input"
                type="url"
                placeholder="直链 / .m3u8 / 分类 .m3u·.pls"
                autocomplete="off"
                required
              />
            </label>
            <p v-if="error" class="form-error">{{ error }}</p>
          </div>
          <div class="edit-foot">
            <button type="button" class="btn-ghost" @click="closeAddModal">取消</button>
            <button class="btn-accent" type="submit" :disabled="adding || !customUrl.trim()">
              {{ adding ? '添加中…' : '添加' }}
            </button>
          </div>
        </form>
      </div>

      <div v-if="editDraft" class="edit-mask" @click.self="closeEdit">
        <div class="edit-sheet" role="dialog" aria-modal="true" aria-label="编辑电台">
          <div class="edit-head">
            <div>
              <p class="eyebrow-sm">Edit frequency</p>
              <h3>编辑电台</h3>
              <p class="edit-lead">修改名称、流地址或封面后保存。</p>
            </div>
            <button type="button" class="icon-btn" title="关闭" aria-label="关闭" @click="closeEdit">
              <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">
                <path d="M6 6l12 12M18 6 6 18"/>
              </svg>
            </button>
          </div>
          <div class="edit-body">
            <div class="edit-cover-block">
              <span class="edit-label">封面</span>
              <div class="edit-cover-row">
                <label class="cover-picker" title="更换封面">
                  <input
                    type="file"
                    accept="image/jpeg,image/png,image/webp,image/gif"
                    hidden
                    @change="onEditCoverFile"
                  />
                  <img v-if="editCoverPreview" class="cover-preview" :src="editCoverPreview" alt="" />
                  <span v-else class="cover-placeholder">上传</span>
                </label>
                <div class="edit-cover-actions">
                  <input
                    v-model="editDraft.favicon"
                    class="edit-input"
                    type="url"
                    placeholder="或粘贴封面图片链接"
                    autocomplete="off"
                    @input="onEditCoverUrlInput"
                  />
                  <button
                    v-if="editCoverPreview || editDraft.favicon"
                    type="button"
                    class="cover-clear"
                    @click="clearEditCover"
                  >清除封面</button>
                </div>
              </div>
            </div>
            <label class="edit-field">
              <span class="edit-label">名称</span>
              <input v-model="editDraft.name" class="edit-input" type="text" autocomplete="off" />
            </label>
            <label class="edit-field">
              <span class="edit-label">流地址</span>
              <input v-model="editDraft.url" class="edit-input" type="url" autocomplete="off" />
            </label>
            <label class="edit-field">
              <span class="edit-label">主页（可选）</span>
              <input v-model="editDraft.homepage" class="edit-input" type="url" autocomplete="off" />
            </label>
            <label class="edit-field">
              <span class="edit-label">标签（可选，逗号分隔）</span>
              <input v-model="editDraft.tags" class="edit-input" type="text" autocomplete="off" />
            </label>
            <p v-if="editError" class="form-error">{{ editError }}</p>
          </div>
          <div class="edit-foot">
            <button type="button" class="btn-ghost" @click="removeEditing">移除</button>
            <span class="edit-foot-spacer" />
            <button type="button" class="btn-ghost" @click="closeEdit">取消</button>
            <button type="button" class="btn-accent" :disabled="editSaving" @click="saveEdit">
              {{ editSaving ? '保存中…' : '保存' }}
            </button>
          </div>
        </div>
      </div>
    </Teleport>
  </div>
</template>

<script setup>
import { computed, onActivated, onDeactivated, onMounted, onUnmounted, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import { api } from '../api.js'
import { pluginFlags } from '../stores/plugins.js'
import FavoriteIcon from '../components/FavoriteIcon.vue'
import SearchInput from '../components/SearchInput.vue'
import { SEARCH_HISTORY_KEYS } from '../composables/useSearchHistory.js'
import { appConfirm } from '../stores/appDialog.js'
import { currentUser } from '../utils/auth.js'
import { toPlayableCoverUrl } from '../utils/coverDisplay.js'
import { supportsElementFullscreen } from '../utils/device.js'
import {
  buildCacheKey,
  cacheUserPart,
  isCacheFresh,
  readScreenCache,
  runIdle,
  writeScreenCache,
} from '../utils/screenDataCache.js'

defineOptions({ name: 'Radio' })
import {
  coverUrl,
  currentPlaying,
  isBuffering,
  isLiveRadioPlaying,
  isPaused,
  loadingPlay,
  playNext,
  playPrev,
  playRadioStation,
  resumeOrTogglePause,
  setVolume,
  unlockAudioFromGesture,
  volume,
} from '../stores/player.js'

const router = useRouter()

/** @type {import('vue').Ref<'radio' | 'mine' | 'directory'>} */
const viewTab = ref('radio')
const radioPageRef = ref(null)
/** 网页内铺满视口（盖住侧栏/底栏） */
const pageFullscreen = ref(false)
/** 浏览器/系统全屏 API */
const screenFullscreen = ref(false)

const stations = ref([])
const loadingStations = ref(true)
const STATIONS_CACHE_BASE = 'lemon-radio-stations-v1'
const mineSelectMode = ref(false)
const selectedMineIds = ref(new Set())
const mineBatchBusy = ref(false)
const showAddModal = ref(false)
const customName = ref('')
const customUrl = ref('')
const customCoverUrl = ref('')
const customCoverData = ref('')
const customCoverPreview = ref('')
const addCoverInput = ref(null)
const adding = ref(false)
const error = ref('')
const toast = ref(null)

const editDraft = ref(null)
const editCoverData = ref('')
const editCoverPreview = ref('')
const editClearCover = ref(false)
const editSaving = ref(false)
const editError = ref('')

const searchQ = ref('')
const dirSearchRef = ref(null)
const searching = ref(false)
const searched = ref(false)
const results = ref([])
/** 服务端 Radio Browser 本地索引总量 */
const indexCacheCount = ref(0)
/** 当前结果页中来自本地索引的条数 */
const localInPage = ref(0)
const remoteInPage = ref(0)
/** local | remote | local-fallback | '' */
const resultFrom = ref('')
/** 'hot' | 'cn' | 'fm' | 'search' */
const catalogScope = ref('hot')
const catalogPage = ref(0)
const savingUuid = ref('')
const tuneIndex = ref(0)

const CATALOG_CACHE_BASE = 'lemon-radio-catalog-v2'
/** 推荐目录依赖后台连通探测，缓存过久会一直显示未过滤的旧列表 */
const CATALOG_CACHE_MAX_AGE_MS = 10 * 60 * 1000
const catalogPrefetching = { hot: false, cn: false, fm: false }

function normalizeCatalogScope(scope) {
  const s = String(scope || '').toLowerCase()
  if (s === 'cn' || s === 'fm') return s
  return 'hot'
}

const clockText = ref('--:--')
let toastTimer = 0
let lcdMeterTimer = 0
let clockTimer = 0

const lcdMeterHeights = ref(Array.from({ length: 12 }, () => 28 + Math.random() * 40))
const signalHeights = ref(Array.from({ length: 28 }, () => 20 + Math.random() * 55))
const dockMeterHeights = ref(Array.from({ length: 10 }, () => 25 + Math.random() * 50))

const ART_GRADIENTS = [
  'linear-gradient(140deg,#d8a45e,#a65d3b)',
  'linear-gradient(140deg,#76595c,#302a2e)',
  'linear-gradient(140deg,#70858a,#304147)',
  'linear-gradient(140deg,#5f8c8b,#244850)',
  'linear-gradient(140deg,#bd926b,#77513c)',
  'linear-gradient(140deg,#66765b,#2f3b2e)',
  'linear-gradient(140deg,#bd7448,#71382f)',
  'linear-gradient(140deg,#45546f,#1e2533)',
]

function coverGradient(item) {
  const key = String(item?.id || item?.stationuuid || item?.name || item?.url || '')
  let hash = 0
  for (let i = 0; i < key.length; i += 1) hash = (hash * 31 + key.charCodeAt(i)) >>> 0
  return { background: ART_GRADIENTS[hash % ART_GRADIENTS.length] }
}

function tickLcdMeter() {
  if (radioBuffering.value) {
    const t = Date.now() / 180
    lcdMeterHeights.value = lcdMeterHeights.value.map((_, i) => {
      const wave = (Math.sin(t + i * 0.55) + 1) * 0.5
      return 22 + wave * 58
    })
    signalHeights.value = signalHeights.value.map((_, i) => {
      const wave = (Math.sin(t + i * 0.4) + 1) * 0.5
      return 18 + wave * 50
    })
    dockMeterHeights.value = dockMeterHeights.value.map((_, i) => {
      const wave = (Math.sin(t + i * 0.6) + 1) * 0.5
      return 20 + wave * 55
    })
    return
  }
  if (liveOnAir.value) {
    lcdMeterHeights.value = lcdMeterHeights.value.map(() => 18 + Math.random() * 72)
    signalHeights.value = signalHeights.value.map((_, i) => {
      const wave = Math.sin(Date.now() / 430 + i * 0.68)
      return Math.min(96, 22 + Math.abs(wave) * 52 + Math.random() * 25)
    })
    dockMeterHeights.value = dockMeterHeights.value.map((_, i) => {
      const wave = Math.sin(Date.now() / 480 + i * 0.72)
      return Math.min(96, 22 + Math.abs(wave) * 55 + Math.random() * 18)
    })
    return
  }
  lcdMeterHeights.value = lcdMeterHeights.value.map((h) => h * 0.82 + 12)
  signalHeights.value = signalHeights.value.map((_, i) => 4 + (i % 4) * 3)
  dockMeterHeights.value = dockMeterHeights.value.map((_, i) => 4 + (i % 4) * 3)
}

function updateClock() {
  const now = new Date()
  clockText.value = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`
}

function showToast(text, type = 'ok') {
  toast.value = { text, type }
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => { toast.value = null }, 3200)
}

function syncPageFullscreenClass(on) {
  try {
    document.documentElement.classList.toggle('radio-page-fullscreen', Boolean(on))
    document.body.classList.toggle('radio-page-fullscreen', Boolean(on))
  } catch {}
}

function setPageFullscreen(on) {
  pageFullscreen.value = Boolean(on)
  syncPageFullscreenClass(pageFullscreen.value)
}

function resetRadioScroll() {
  const el = radioPageRef.value
  try {
    if (el) el.scrollTop = 0
  } catch {}
  try {
    const main = el?.closest?.('.content, .route-view-host, main')
    if (main) main.scrollTop = 0
  } catch {}
  try {
    window.scrollTo?.(0, 0)
  } catch {}
}

function isRadioNativeFullscreen() {
  const el = radioPageRef.value
  const fs = document.fullscreenElement || document.webkitFullscreenElement
  if (!fs) return false
  return Boolean(el && (fs === el || el.contains(fs) || fs === document.documentElement))
}

function syncScreenFullscreenState() {
  const was = screenFullscreen.value
  screenFullscreen.value = isRadioNativeFullscreen()
  if (screenFullscreen.value) {
    setPageFullscreen(true)
    return
  }
  // 系统全屏被 Esc 关掉时，一并退出网页全屏并回到顶部，避免顶栏被滚出视口
  if (was && pageFullscreen.value) {
    setPageFullscreen(false)
    resetRadioScroll()
  }
}

async function exitScreenFullscreen() {
  if (!document.fullscreenElement && !document.webkitFullscreenElement) {
    screenFullscreen.value = false
    return
  }
  try {
    if (document.exitFullscreen) await document.exitFullscreen()
    else if (document.webkitExitFullscreen) await document.webkitExitFullscreen()
  } catch {}
  screenFullscreen.value = false
}

async function enterScreenFullscreen() {
  const el = radioPageRef.value
  if (!el) return false
  unlockAudioFromGesture()
  setPageFullscreen(true)
  if (!supportsElementFullscreen()) {
    showToast('当前环境不支持屏幕全屏，已改为网页全屏')
    return false
  }
  try {
    if (el.requestFullscreen) await el.requestFullscreen({ navigationUI: 'hide' })
    else if (el.webkitRequestFullscreen) await el.webkitRequestFullscreen()
    else if (document.documentElement.requestFullscreen) {
      await document.documentElement.requestFullscreen()
    }
  } catch {
    showToast('无法进入屏幕全屏，已改为网页全屏')
  }
  syncScreenFullscreenState()
  return screenFullscreen.value
}

function togglePageFullscreen() {
  if (pageFullscreen.value) {
    exitAnyFullscreen().catch(() => {})
    return
  }
  setPageFullscreen(true)
}

async function toggleScreenFullscreen() {
  if (screenFullscreen.value) {
    await exitAnyFullscreen()
    return
  }
  await enterScreenFullscreen()
}

async function exitAnyFullscreen() {
  await exitScreenFullscreen()
  setPageFullscreen(false)
  screenFullscreen.value = false
  resetRadioScroll()
}

function onRadioFullscreenKeydown(e) {
  if (e.key !== 'Escape') return
  if (!pageFullscreen.value && !screenFullscreen.value) return
  e.preventDefault()
  exitAnyFullscreen().catch(() => {})
}

function goBack() {
  if (pageFullscreen.value || screenFullscreen.value) {
    exitAnyFullscreen().catch(() => {})
    return
  }
  if (window.history.length > 1) router.back()
  else router.push('/library')
}

function truncate(s, n) {
  const t = String(s || '')
  return t.length > n ? `${t.slice(0, n)}…` : t
}

function tagChips(raw, limit = 3) {
  return String(raw || '')
    .split(/[,，;/|]+/)
    .map((t) => t.trim())
    .filter(Boolean)
    .slice(0, limit)
    .map((t) => truncate(t, 16))
}

function stationCategory(st) {
  return tagChips(st?.tags, 1)[0] || (st?.source === 'radio-browser' ? '公共目录' : '自定义')
}

function publicCategory(item) {
  const bits = [item?.country, tagChips(item?.tags, 1)[0], item?.bitrate ? `${item.bitrate}k` : '']
    .filter(Boolean)
  return bits[0] || '公共台'
}

function coverSrc(url) {
  return toPlayableCoverUrl(url || '') || String(url || '')
}

function onImgError(e) {
  try { e.target.style.display = 'none' } catch {}
}

function readImageAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    if (!file) {
      reject(new Error('未选择文件'))
      return
    }
    if (!/^image\/(jpeg|jpg|png|webp|gif)$/i.test(file.type || '')) {
      reject(new Error('请选择 JPG / PNG / WebP / GIF 图片'))
      return
    }
    if (file.size > 6 * 1024 * 1024) {
      reject(new Error('封面不能超过 6MB'))
      return
    }
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result || ''))
    reader.onerror = () => reject(new Error('读取图片失败'))
    reader.readAsDataURL(file)
  })
}

async function onAddCoverFile(e) {
  const file = e.target?.files?.[0]
  e.target.value = ''
  if (!file) return
  try {
    const data = await readImageAsDataUrl(file)
    customCoverData.value = data
    customCoverPreview.value = data
    customCoverUrl.value = ''
  } catch (err) {
    error.value = err?.message || '封面读取失败'
  }
}

function clearAddCover() {
  customCoverData.value = ''
  customCoverPreview.value = ''
  customCoverUrl.value = ''
  if (addCoverInput.value) addCoverInput.value.value = ''
}

function openAddModal() {
  error.value = ''
  showAddModal.value = true
}

function closeAddModal() {
  showAddModal.value = false
  error.value = ''
}

function openEdit(st) {
  if (!st) return
  editError.value = ''
  editClearCover.value = false
  editCoverData.value = ''
  editCoverPreview.value = st.favicon ? coverSrc(st.favicon) : ''
  editDraft.value = {
    id: st.id,
    name: st.name || '',
    url: st.url || '',
    homepage: st.homepage || '',
    favicon: /^https?:\/\//i.test(st.favicon || '') ? st.favicon : '',
    tags: st.tags || '',
  }
}

function closeEdit() {
  editDraft.value = null
  editCoverData.value = ''
  editCoverPreview.value = ''
  editClearCover.value = false
  editError.value = ''
}

async function onEditCoverFile(e) {
  const file = e.target?.files?.[0]
  e.target.value = ''
  if (!file || !editDraft.value) return
  try {
    const data = await readImageAsDataUrl(file)
    editCoverData.value = data
    editCoverPreview.value = data
    editClearCover.value = false
    editDraft.value.favicon = ''
  } catch (err) {
    editError.value = err?.message || '封面读取失败'
  }
}

function onEditCoverUrlInput() {
  editCoverData.value = ''
  editClearCover.value = false
  const u = String(editDraft.value?.favicon || '').trim()
  editCoverPreview.value = u ? coverSrc(u) : ''
}

function clearEditCover() {
  editCoverData.value = ''
  editCoverPreview.value = ''
  editClearCover.value = true
  if (editDraft.value) editDraft.value.favicon = ''
}

async function saveEdit() {
  if (!editDraft.value?.id) return
  const url = String(editDraft.value.url || '').trim()
  if (!url) {
    editError.value = '请填写流地址'
    return
  }
  editSaving.value = true
  editError.value = ''
  try {
    const body = {
      name: String(editDraft.value.name || '').trim(),
      url,
      homepage: String(editDraft.value.homepage || '').trim(),
      tags: String(editDraft.value.tags || '').trim(),
    }
    if (editClearCover.value) body.clearCover = true
    else if (editCoverData.value) body.favicon = editCoverData.value
    else if (String(editDraft.value.favicon || '').trim()) {
      body.favicon = String(editDraft.value.favicon).trim()
    }
    await api.radio.updateStation(editDraft.value.id, body)
    showToast('已保存')
    closeEdit()
    await loadStations()
  } catch (e) {
    editError.value = e?.message || '保存失败'
  } finally {
    editSaving.value = false
  }
}

const savedUrlSet = computed(() => new Set(stations.value.map((s) => s.url)))

function isSavedUrl(url) {
  return savedUrlSet.value.has(String(url || ''))
}

function isPlayingStation(st) {
  const cur = currentPlaying.value
  if (!cur) return false
  const id = cur.radioStationId || (cur.source === 'radio' ? cur.id : '')
  return Boolean(id && id === st.id)
}

function isBufferingStation(st) {
  if (!st?.id || !isBuffering.value) return false
  if (String(loadingPlay.value || '') === String(st.id)) return true
  return isPlayingStation(st)
}

const radioBuffering = computed(() => {
  if (!isBuffering.value) return false
  if (isLiveRadioPlaying()) return true
  const cur = currentPlaying.value
  if (cur && (cur.source === 'radio' || cur.radioStationId || cur.isLive)) return true
  const lid = String(loadingPlay.value || '')
  return Boolean(lid && stations.value.some((s) => String(s.id) === lid))
})

const activeStation = computed(() => {
  const cur = currentPlaying.value
  if (cur && (cur.source === 'radio' || cur.radioStationId || isLiveRadioPlaying())) {
    const id = cur.radioStationId || cur.id
    const found = stations.value.find((s) => s.id === id)
      || stations.value.find((s) => s.url && s.url === cur.streamUrl)
    if (found) return found
    return {
      id,
      name: cur.name || '网络电台',
      tags: cur.album || '',
      favicon: cur.picUrl || cur.img || '',
      homepage: cur.homepage || '',
      url: cur.streamUrl || '',
      source: cur.radioOrigin || 'radio',
      externalId: cur.radioStationId || id || '',
    }
  }
  return stations.value[tuneIndex.value] || null
})

const activeIsSaved = computed(() => {
  const st = activeStation.value
  if (!st) return false
  if (st.id && stations.value.some((s) => s.id === st.id)) return true
  return isSavedUrl(st.url)
})

const canFavoriteActive = computed(() => Boolean(activeStation.value?.url || activeIsSaved.value))

const infoFavBusy = ref(false)

const activeCover = computed(() => coverUrl.value || '')
const liveOnAir = computed(() => (
  isLiveRadioPlaying()
  && !isPaused.value
  && !radioBuffering.value
  && Boolean(currentPlaying.value)
))
const volumePct = computed(() => Math.round((Number(volume.value) || 0) * 100))
const tuneMax = computed(() => Math.max(0, stations.value.length - 1))
const tuneLabel = computed(() => {
  if (!stations.value.length) return '—'
  return `${String(tuneIndex.value + 1).padStart(2, '0')} / ${String(stations.value.length).padStart(2, '0')}`
})

const channelCode = computed(() => {
  const name = activeStation.value?.name || ''
  if (!name) return '—'
  const digits = name.replace(/\D/g, '')
  if (digits.length >= 2) return digits.slice(0, 2)
  return name.slice(0, 2).toUpperCase()
})

const lcdTitle = computed(() => activeStation.value?.name || '待机')

const sourceLabel = computed(() => {
  const s = activeStation.value
  if (!s) return '—'
  if (s.source === 'radio-browser') return '公共目录'
  if (s.source === 'user') return '自定义'
  if (s.url && !activeIsSaved.value) return '公共目录'
  return '电台'
})

const catalogEmptyHint = computed(() => {
  if (catalogScope.value === 'fm') return '国内 FM 目录尚未同步完成，稍后再试或改用搜索'
  if (catalogScope.value === 'cn') return '暂无可用国内台，稍后再试或改用搜索'
  return '换个关键词试试'
})

const rankedBy = ref('')
const liveOnlyResults = ref(false)

const resultSourceHint = computed(() => {
  const total = results.value.length
  const local = localInPage.value
  const remote = remoteInPage.value
  const cached = indexCacheCount.value
  const latencyRanked = rankedBy.value === 'latency'
  if (catalogScope.value === 'fm') {
    if (!total) {
      return cached > 0
        ? `服务端本地索引已缓存 ${cached} 个电台，FM 目录后台定时同步 / 连通探测中。`
        : '国内 FM 目录尚未就绪，后台将定时同步并做连通探测。'
    }
    return latencyRanked
      ? `国内 FM：优先展示已连通、延迟较低的电台（本页 ${total} 条${liveOnlyResults.value ? '，仅可用' : ''}）。`
      : `国内 FM 广播（iptv.hacks.tools 同源），本页 ${total} 条；索引共缓存 ${cached} 个电台。`
  }
  if (!total) {
    return cached > 0
      ? `服务端本地索引已缓存 ${cached} 个电台，后台仍在静默补充与连通探测。`
      : '本地索引尚未就绪，首次搜索可能稍慢并会写入缓存。'
  }
  if (latencyRanked) {
    return `推荐已按连通性与延迟排序（本页 ${total} 条${liveOnlyResults.value ? '，仅可用台' : ''}；索引 ${cached}）。后台持续静默复测。`
  }
  if (resultFrom.value === 'local') {
    return `本页 ${local}/${total} 条均来自本地索引（共缓存 ${cached} 个电台）。`
  }
  if (resultFrom.value === 'local-fallback') {
    return `外网暂不可用，本页 ${local}/${total} 条来自本地索引（共缓存 ${cached} 个电台）。`
  }
  if (remote > 0 && local > 0) {
    return `本页本地 ${local} 条、外网新拉取 ${remote} 条；结果已回写索引（共缓存 ${cached} 个电台）。`
  }
  if (remote > 0) {
    return `本页 ${remote} 条来自外网，已写入本地索引（共缓存 ${cached} 个电台）。`
  }
  return `本页本地 ${local}/${total} 条；索引共缓存 ${cached} 个电台。`
})

const statusLabel = computed(() => {
  if (radioBuffering.value) return '缓冲中…'
  if (liveOnAir.value) return '直播中'
  if (isLiveRadioPlaying() && isPaused.value) return '已暂停'
  if (activeStation.value) return '待命'
  return '未选择'
})

const dockStatusText = computed(() => {
  if (radioBuffering.value) return '缓冲中'
  if (liveOnAir.value) return '正在收听直播'
  if (isLiveRadioPlaying() && isPaused.value) return '直播已暂停'
  if (activeStation.value) return '待命'
  return '未选择电台'
})

const tagList = computed(() => {
  const raw = String(activeStation.value?.tags || '')
  return raw.split(/[,，;/|]+/).map((t) => t.trim()).filter(Boolean).slice(0, 6)
})

function syncTuneFromPlaying() {
  const cur = currentPlaying.value
  if (!cur) return
  const id = cur.radioStationId || (cur.source === 'radio' ? cur.id : '')
  if (!id) return
  const idx = stations.value.findIndex((s) => s.id === id)
  if (idx >= 0) tuneIndex.value = idx
}

watch(stations, () => {
  if (tuneIndex.value > tuneMax.value) tuneIndex.value = tuneMax.value
  syncTuneFromPlaying()
})

watch(currentPlaying, () => syncTuneFromPlaying())

function onVolumeInput(e) {
  const n = Number(e.target.value)
  setVolume(Math.min(1, Math.max(0, n / 100)))
}

async function onTuneInput(e) {
  const idx = Number(e.target.value) || 0
  tuneIndex.value = idx
  const st = stations.value[idx]
  if (st) await onPlay(st)
}

async function onTogglePlay() {
  error.value = ''
  try {
    if (isLiveRadioPlaying() && currentPlaying.value) {
      await resumeOrTogglePause()
      return
    }
    const st = activeStation.value || stations.value[0]
    if (!st) {
      showToast('请先添加或搜索电台', 'err')
      return
    }
    await onPlay(st)
  } catch (e) {
    error.value = e?.message || '播放失败'
  }
}

async function onPrev() {
  if (!stations.value.length) return
  if (isLiveRadioPlaying() && stations.value.length > 1) {
    await playPrev()
    return
  }
  const next = (tuneIndex.value - 1 + stations.value.length) % stations.value.length
  tuneIndex.value = next
  await onPlay(stations.value[next])
}

async function onNext() {
  if (!stations.value.length) return
  if (isLiveRadioPlaying() && stations.value.length > 1) {
    await playNext()
    return
  }
  const next = (tuneIndex.value + 1) % stations.value.length
  tuneIndex.value = next
  await onPlay(stations.value[next])
}

function stationsCacheKey() {
  return buildCacheKey(STATIONS_CACHE_BASE, [cacheUserPart(currentUser.value)])
}

function persistStationsCache() {
  writeScreenCache(stationsCacheKey(), {
    list: (stations.value || []).slice(0, 200),
  })
}

function hydrateStationsFromCache() {
  const cached = readScreenCache(stationsCacheKey())
  if (!Array.isArray(cached?.list) || !cached.list.length) return false
  stations.value = cached.list
  loadingStations.value = false
  return true
}

async function loadStations({ silent = false } = {}) {
  const hadCache = stations.value.length > 0 || hydrateStationsFromCache()
  // 有本地列表先秒开；无缓存才亮「加载中」
  if (!hadCache && !silent) loadingStations.value = true
  if (!silent) error.value = ''
  try {
    const res = await api.radio.stations()
    stations.value = Array.isArray(res?.data) ? res.data : []
    persistStationsCache()
  } catch (e) {
    if (!stations.value.length) error.value = e?.message || '加载电台失败'
  } finally {
    loadingStations.value = false
  }
}

function looksLikeStationListUrl(raw) {
  try {
    const p = new URL(String(raw || '').trim()).pathname.toLowerCase()
    if (/\.m3u8$/i.test(p)) return false
    return /\.m3u$/i.test(p) || /\.pls$/i.test(p)
  } catch {
    const p = String(raw || '').split(/[?#]/)[0].toLowerCase()
    if (/\.m3u8$/i.test(p)) return false
    return /\.m3u$/i.test(p) || /\.pls$/i.test(p)
  }
}

async function onAddCustom() {
  const url = customUrl.value.trim()
  if (!url) {
    error.value = '请填写流地址'
    return
  }
  adding.value = true
  error.value = ''
  try {
    const cover = customCoverData.value || customCoverUrl.value.trim()
    const asList = looksLikeStationListUrl(url)
    if (asList) {
      const res = await api.radio.importStations({
        url,
        name: customName.value.trim() || undefined,
        favicon: cover || undefined,
        source: 'user',
      })
      const data = res?.data || {}
      const added = Number(data.added) || 0
      const skipped = Number(data.skipped) || 0
      const total = Number(data.total) || 0
      customName.value = ''
      customUrl.value = ''
      clearAddCover()
      closeAddModal()
      const parts = [`已导入 ${added} 个电台`]
      if (skipped) parts.push(`跳过 ${skipped} 个已存在`)
      if (data.truncated) parts.push(`列表共 ${total} 条，已截断`)
      showToast(parts.join('，'))
      await loadStations()
      viewTab.value = 'mine'
      return
    }

    const res = await api.radio.addStation({
      name: customName.value.trim(),
      url,
      favicon: cover || undefined,
      source: 'user',
    })
    const imp = res?.import
    customName.value = ''
    customUrl.value = ''
    clearAddCover()
    closeAddModal()
    if (imp && (imp.added > 1 || imp.total > 1)) {
      const parts = [`已导入 ${imp.added || 0} 个电台`]
      if (imp.skipped) parts.push(`跳过 ${imp.skipped} 个已存在`)
      showToast(parts.join('，'))
    } else {
      showToast('已添加到我的电台')
    }
    await loadStations()
    viewTab.value = 'mine'
  } catch (e) {
    error.value = e?.message || '添加失败'
  } finally {
    adding.value = false
  }
}

async function onRemove(st, { confirm: needConfirm = true, silent = false } = {}) {
  if (!st?.id) return false
  if (needConfirm) {
    const ok = await appConfirm({
      title: '取消收藏',
      message: `确定取消收藏「${st.name || '未命名电台'}」？`,
      confirmText: '取消收藏',
      danger: true,
    })
    if (!ok) return false
  }
  try {
    await api.radio.removeStation(st.id)
    if (!silent) showToast('已取消收藏')
    selectedMineIds.value.delete(st.id)
    selectedMineIds.value = new Set(selectedMineIds.value)
    await loadStations()
    return true
  } catch (e) {
    error.value = e?.message || '取消收藏失败'
    if (!silent) showToast(error.value, 'err')
    return false
  }
}

async function onUnfavorite(st) {
  await onRemove(st)
}

const allMineSelected = computed(() => (
  stations.value.length > 0
  && stations.value.every((st) => selectedMineIds.value.has(st.id))
))

function enterMineSelectMode() {
  mineSelectMode.value = true
  selectedMineIds.value = new Set()
}

function exitMineSelectMode() {
  mineSelectMode.value = false
  selectedMineIds.value = new Set()
  mineBatchBusy.value = false
}

function toggleMineSelected(id) {
  if (!id || mineBatchBusy.value) return
  const next = new Set(selectedMineIds.value)
  if (next.has(id)) next.delete(id)
  else next.add(id)
  selectedMineIds.value = next
}

function toggleSelectAllMine() {
  if (allMineSelected.value) {
    selectedMineIds.value = new Set()
    return
  }
  selectedMineIds.value = new Set(stations.value.map((st) => st.id).filter(Boolean))
}

async function batchUnfavorite() {
  const ids = [...selectedMineIds.value]
  if (!ids.length || mineBatchBusy.value) return
  const count = ids.length
  const confirmed = await appConfirm({
    title: '批量取消收藏',
    message: `确定取消收藏选中的 ${count} 个电台？`,
    confirmText: '取消收藏',
    danger: true,
  })
  if (!confirmed) return
  mineBatchBusy.value = true
  error.value = ''
  let ok = 0
  let fail = 0
  try {
    for (const id of ids) {
      const st = stations.value.find((s) => s.id === id) || { id, name: id }
      try {
        await api.radio.removeStation(id)
        ok += 1
        selectedMineIds.value.delete(id)
      } catch {
        fail += 1
      }
    }
    selectedMineIds.value = new Set(selectedMineIds.value)
    await loadStations()
    if (fail) showToast(`已取消 ${ok} 个，失败 ${fail} 个`, ok ? 'ok' : 'err')
    else showToast(`已取消收藏 ${ok} 个电台`)
    if (!selectedMineIds.value.size) exitMineSelectMode()
  } finally {
    mineBatchBusy.value = false
  }
}

async function removeEditing() {
  if (await onRemove(editDraft.value)) closeEdit()
}

async function onPlay(st) {
  error.value = ''
  unlockAudioFromGesture()
  try {
    const idx = stations.value.findIndex((s) => s.id === st.id)
    if (idx >= 0) tuneIndex.value = idx
    await playRadioStation(st)
  } catch (e) {
    error.value = e?.message || '播放失败，请检查流地址或网络'
    showToast(error.value, 'err')
  }
}

function catalogCacheKey(scope) {
  return buildCacheKey(CATALOG_CACHE_BASE, [normalizeCatalogScope(scope)])
}

function readCatalogCache(scope) {
  const data = readScreenCache(catalogCacheKey(scope))
  if (!Array.isArray(data?.list) || !data.list.length) return null
  if (!isCacheFresh(data.savedAt, CATALOG_CACHE_MAX_AGE_MS)) return null
  return data
}

function writeCatalogCache(scope, list, page = 0) {
  const next = normalizeCatalogScope(scope)
  writeScreenCache(catalogCacheKey(next), {
    scope: next,
    page: Math.max(0, Number(page) || 0),
    list: (Array.isArray(list) ? list : []).slice(0, 60),
    meta: {
      indexCount: indexCacheCount.value,
      localInPage: localInPage.value,
      remoteInPage: remoteInPage.value,
      from: resultFrom.value || '',
      rankedBy: rankedBy.value || '',
      liveOnly: liveOnlyResults.value,
    },
  })
}

function applyCatalogCache(scope, cached) {
  if (!cached?.list?.length) return false
  catalogScope.value = normalizeCatalogScope(scope)
  catalogPage.value = Math.max(0, Number(cached.page) || 0)
  results.value = cached.list
  // 秒开时恢复上次 meta；无 meta 则清零，等网络刷新
  if (cached.meta) applySearchMeta({ meta: cached.meta }, cached.list.length)
  else {
    localInPage.value = 0
    remoteInPage.value = 0
    resultFrom.value = ''
    rankedBy.value = ''
    liveOnlyResults.value = false
  }
  searched.value = true
  searching.value = false
  return true
}

function hydrateCatalogFromCache(scope = 'hot') {
  return applyCatalogCache(scope, readCatalogCache(scope))
}

function pickCatalogPage(scope, { refresh = false, current = 0 } = {}) {
  // 在票选池里随机起点，避免每次打开都是同一批
  const next = normalizeCatalogScope(scope)
  const maxPage = next === 'cn' || next === 'fm' ? 8 : 8
  if (maxPage <= 0) return 0
  if (!refresh) return Math.floor(Math.random() * (maxPage + 1))
  let page = current
  for (let i = 0; i < 8 && page === current; i++) {
    page = Math.floor(Math.random() * (maxPage + 1))
  }
  if (page === current) page = (current + 1) % (maxPage + 1)
  return page
}

function shuffleCatalogList(list) {
  const arr = Array.isArray(list) ? [...list] : []
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1))
    const tmp = arr[i]
    arr[i] = arr[j]
    arr[j] = tmp
  }
  return arr
}

function applySearchMeta(res, fallbackCount = 0) {
  const meta = res?.meta && typeof res.meta === 'object' ? res.meta : null
  if (meta) {
    indexCacheCount.value = Math.max(0, Number(meta.indexCount) || 0)
    localInPage.value = Math.max(0, Number(meta.localInPage) || 0)
    remoteInPage.value = Math.max(0, Number(meta.remoteInPage) || 0)
    resultFrom.value = String(meta.from || '')
    rankedBy.value = String(meta.rankedBy || '')
    liveOnlyResults.value = !!meta.liveOnly
    return
  }
  // 旧接口无 meta：无法区分来源
  localInPage.value = 0
  remoteInPage.value = Math.max(0, fallbackCount)
  resultFrom.value = ''
  rankedBy.value = ''
  liveOnlyResults.value = false
}

async function refreshIndexStatus() {
  try {
    const res = await api.radio.indexStatus()
    const count = Number(res?.data?.count)
    if (Number.isFinite(count) && count >= 0) indexCacheCount.value = count
  } catch {
    /* 状态失败不挡目录 */
  }
}

async function fetchCatalogPage(scope, page, pageSize) {
  const next = normalizeCatalogScope(scope)
  const offset = Math.max(0, page) * pageSize
  const res = next === 'fm'
    ? await api.radio.search({ scope: 'fm', limit: pageSize, offset })
    : next === 'cn'
      ? await api.radio.search({ countrycode: 'CN', limit: pageSize, offset })
      : await api.radio.search({ limit: pageSize, offset })
  const list = Array.isArray(res?.data) ? res.data : []
  applySearchMeta(res, list.length)
  return list
}

async function loadCatalog(scope = 'hot', { refresh = false, silent = false, keepPage = false } = {}) {
  const next = normalizeCatalogScope(scope)
  const pageSize = next === 'hot' ? 24 : 48

  // 有缓存时先秒开，再静默拉同页最新（探测进度 / liveOnly 会变；勿换页）
  if (!refresh) {
    const cached = readCatalogCache(next)
    if (cached?.list?.length) {
      applyCatalogCache(next, cached)
      loadCatalog(next, { refresh: true, silent: true, keepPage: true }).catch(() => {})
      return
    }
    // 后台预载进行中：挂上等待态，等预载回填，避免重复请求
    if (catalogPrefetching[next]) {
      catalogScope.value = next
      searched.value = true
      searching.value = true
      error.value = ''
      return
    }
  }

  if (!keepPage) {
    catalogPage.value = pickCatalogPage(next, {
      refresh,
      current: catalogScope.value === next ? catalogPage.value : -1,
    })
  }
  catalogScope.value = next
  searched.value = true
  if (!silent) {
    searching.value = true
    error.value = ''
  }
  try {
    let page = Math.max(0, catalogPage.value)
    let list = []
    for (let attempt = 0; attempt < 2; attempt++) {
      list = await fetchCatalogPage(next, page, pageSize)
      if (list.length || page === 0) break
      page = 0
      catalogPage.value = 0
    }
    // 连通延迟排序时保留服务端顺序，不再打乱
    const ordered = rankedBy.value === 'latency' ? list : shuffleCatalogList(list)
    if (ordered.length) {
      results.value = ordered
      writeCatalogCache(next, ordered, page)
      refreshIndexStatus().catch(() => {})
      if (refresh && !silent) showToast(rankedBy.value === 'latency' ? '已换一批低延迟台' : '已换一批')
    } else if (!silent && !results.value.length) {
      results.value = []
      applySearchMeta(null, 0)
    }
  } catch (e) {
    if (!silent && !results.value.length) {
      results.value = []
      applySearchMeta(null, 0)
      const failHint = next === 'fm' ? 'FM 目录加载失败' : next === 'cn' ? '国内目录加载失败' : '热门目录加载失败'
      error.value = e?.message || failHint
    }
  } finally {
    if (!silent) searching.value = false
  }
}

async function prefetchCatalog(scope = 'hot', { force = false } = {}) {
  const next = normalizeCatalogScope(scope)
  if (catalogPrefetching[next]) return
  if (!force && readCatalogCache(next)?.list?.length) return
  catalogPrefetching[next] = true
  try {
    const pageSize = next === 'hot' ? 24 : 48
    const page = pickCatalogPage(next, {
      refresh: true,
      current: catalogScope.value === next ? catalogPage.value : -1,
    })
    let list = await fetchCatalogPage(next, page, pageSize)
    if (!list.length && page !== 0) list = await fetchCatalogPage(next, 0, pageSize)
    if (!list.length) return
    const ordered = rankedBy.value === 'latency' ? list : shuffleCatalogList(list)
    writeCatalogCache(next, ordered, list.length ? page : 0)
    // 仅当当前正在看这一档、且还在等结果时，直接灌进页面
    if (catalogScope.value === next && (searching.value || !results.value.length)) {
      catalogPage.value = page
      results.value = ordered
      searched.value = true
      searching.value = false
    } else if (next === 'hot' && !results.value.length && catalogScope.value === 'hot') {
      catalogScope.value = 'hot'
      catalogPage.value = page
      results.value = ordered
      searched.value = true
      searching.value = false
    }
  } catch {
    /* 预载失败静默 */
  } finally {
    catalogPrefetching[next] = false
  }
}

function prefetchCatalogScopes(scopes = ['hot', 'cn', 'fm'], { force = false } = {}) {
  return Promise.all(
    (Array.isArray(scopes) ? scopes : [scopes]).map((s) =>
      prefetchCatalog(s, { force }).catch(() => {}),
    ),
  )
}

function refreshCatalog() {
  if (searching.value) return
  const scope = normalizeCatalogScope(catalogScope.value)
  return loadCatalog(scope, { refresh: true })
}

async function onSearch() {
  const q = searchQ.value.trim()
  if (!q) {
    await loadCatalog(normalizeCatalogScope(catalogScope.value))
    return
  }
  dirSearchRef.value?.remember?.(q)
  catalogScope.value = 'search'
  searching.value = true
  searched.value = true
  error.value = ''
  try {
    const res = await api.radio.search({ q, limit: 40 })
    results.value = Array.isArray(res?.data) ? res.data : []
    applySearchMeta(res, results.value.length)
    refreshIndexStatus().catch(() => {})
  } catch (e) {
    results.value = []
    localInPage.value = 0
    remoteInPage.value = 0
    resultFrom.value = ''
    rankedBy.value = ''
    liveOnlyResults.value = false
    error.value = e?.message || '搜索失败'
  } finally {
    searching.value = false
  }
}

async function onSavePublic(item) {
  if (!item?.url) return
  if (isSavedUrl(item.url)) {
    const saved = stations.value.find((s) => s.url === item.url)
    if (!saved?.id) {
      showToast('未找到收藏记录', 'err')
      return
    }
    savingUuid.value = item.stationuuid || item.url
    try {
      await onRemove(saved)
    } finally {
      savingUuid.value = ''
    }
    return
  }
  savingUuid.value = item.stationuuid || item.url
  try {
    await api.radio.addStation({
      name: item.name,
      url: item.url,
      homepage: item.homepage,
      favicon: item.favicon,
      tags: item.tags,
      source: 'radio-browser',
      externalId: item.stationuuid,
    })
    showToast('已收藏')
    await loadStations()
  } catch (e) {
    error.value = e?.message || '收藏失败'
  } finally {
    savingUuid.value = ''
  }
}

async function onPlayPublic(item) {
  if (!item?.url) return
  error.value = ''
  unlockAudioFromGesture()
  try {
    const saved = stations.value.find((s) => s.url === item.url)
    if (saved) {
      await playRadioStation(saved)
      return
    }
    // 公共目录：直接播放，不自动写入收藏
    await playRadioStation({
      id: item.stationuuid || item.url,
      name: item.name,
      url: item.url,
      homepage: item.homepage,
      favicon: item.favicon,
      tags: item.tags,
      source: 'radio-browser',
      radioOrigin: 'radio-browser',
    })
  } catch (e) {
    error.value = e?.message || '播放失败'
    showToast(error.value, 'err')
  }
}

async function onToggleInfoFavorite() {
  const st = activeStation.value
  if (!st || infoFavBusy.value) return
  infoFavBusy.value = true
  error.value = ''
  try {
    if (activeIsSaved.value) {
      const saved = stations.value.find((s) => s.id === st.id)
        || stations.value.find((s) => s.url && s.url === st.url)
      if (!saved?.id) {
        showToast('未找到收藏记录')
        return
      }
      const ok = await appConfirm({
        title: '取消收藏',
        message: `确定取消收藏「${saved.name || '未命名电台'}」？`,
        confirmText: '取消收藏',
        danger: true,
      })
      if (!ok) return
      await api.radio.removeStation(saved.id)
      showToast('已取消收藏')
      await loadStations()
      return
    }
    if (!st.url) {
      showToast('当前电台无法收藏', 'err')
      return
    }
    if (isSavedUrl(st.url)) {
      showToast('已在收藏中')
      return
    }
    await api.radio.addStation({
      name: st.name,
      url: st.url,
      homepage: st.homepage,
      favicon: st.favicon,
      tags: st.tags,
      source: st.source === 'radio-browser' ? 'radio-browser' : (st.source || 'radio-browser'),
      externalId: st.externalId || st.id,
    })
    showToast('已收藏')
    await loadStations()
  } catch (e) {
    error.value = e?.message || '收藏操作失败'
    showToast(error.value, 'err')
  } finally {
    infoFavBusy.value = false
  }
}

watch(customCoverUrl, (v) => {
  if (customCoverData.value) return
  const u = String(v || '').trim()
  customCoverPreview.value = u ? coverSrc(u) : ''
})

function catalogNeedsNetwork(scope) {
  // 无新鲜缓存才拉网；半 TTL 内不后台刷，避免固定目录每次打开都打 Radio Browser
  const data = readScreenCache(catalogCacheKey(normalizeCatalogScope(scope)))
  if (!Array.isArray(data?.list) || !data.list.length) return true
  return !isCacheFresh(data.savedAt, CATALOG_CACHE_MAX_AGE_MS)
}

watch(
  () => pluginFlags.value.radioPublicCatalog,
  (on) => {
    if (!on && viewTab.value === 'directory') viewTab.value = 'radio'
  },
)

watch(viewTab, (tab) => {
  if (tab !== 'mine' && mineSelectMode.value) exitMineSelectMode()
  if (tab !== 'directory') return
  if (!pluginFlags.value.radioPublicCatalog) {
    viewTab.value = 'radio'
    return
  }
  refreshIndexStatus().catch(() => {})
  // 进目录时顺带预热国内 / FM，点筛选尽量秒开
  prefetchCatalogScopes(['hot', 'cn', 'fm'], { force: false }).catch(() => {})
  if (results.value.length && searched.value) return
  const scope = normalizeCatalogScope(catalogScope.value)
  if (hydrateCatalogFromCache(scope)) {
    if (catalogNeedsNetwork(scope)) {
      prefetchCatalogScopes([scope], { force: true }).catch(() => {})
    }
    return
  }
  if (!searching.value) loadCatalog('hot').catch(() => {})
})

onMounted(async () => {
  updateClock()
  lcdMeterTimer = window.setInterval(tickLcdMeter, 160)
  clockTimer = window.setInterval(updateClock, 30000)
  document.addEventListener('fullscreenchange', syncScreenFullscreenState)
  document.addEventListener('webkitfullscreenchange', syncScreenFullscreenState)
  window.addEventListener('keydown', onRadioFullscreenKeydown)
  // 热门目录 + 我的电台：先本地缓存秒开，再按需静默刷新
  hydrateCatalogFromCache('hot')
  hydrateStationsFromCache()
  await loadStations({ silent: true })
  refreshIndexStatus().catch(() => {})
  runIdle(() => {
    prefetchCatalogScopes(['hot', 'cn', 'fm'], { force: false }).catch(() => {})
  }, 900)
})

onActivated(() => {
  // keep-alive 回访：有缓存就不挡 UI，后台轻量对齐
  if (!stations.value.length) hydrateStationsFromCache()
  loadStations({ silent: true }).catch(() => {})
  if (!results.value.length) hydrateCatalogFromCache(normalizeCatalogScope(catalogScope.value))
})

onDeactivated(() => {
  exitAnyFullscreen().catch(() => {})
})

onUnmounted(() => {
  clearTimeout(toastTimer)
  clearInterval(lcdMeterTimer)
  clearInterval(clockTimer)
  document.removeEventListener('fullscreenchange', syncScreenFullscreenState)
  document.removeEventListener('webkitfullscreenchange', syncScreenFullscreenState)
  window.removeEventListener('keydown', onRadioFullscreenKeydown)
  exitAnyFullscreen().catch(() => {})
})
</script>

<style scoped>
.radio-page {
  /* 与全站主题 token 对齐；LCD / 深色机箱保留局部色 */
  --rx-bg: var(--bg);
  --rx-cream: var(--bg-sidebar);
  --rx-cream-deep: var(--bg-elevated);
  --rx-panel: var(--bg-card);
  --rx-ink: var(--text);
  --rx-ink-deep: var(--text);
  --rx-muted: var(--text-secondary);
  --rx-muted-soft: var(--text-muted);
  --rx-line: var(--border);
  --rx-line-soft: var(--border-light);
  --rx-accent: var(--accent);
  --rx-accent-deep: var(--lemon-dark);
  --rx-accent-hot: var(--lemon-light);
  --rx-wood: #3e3429;
  --rx-lcd: #2a342c;
  --rx-lcd-text: #e2ecca;
  --rx-dark: #30362d;
  --rx-serif: var(--serif);
  --rx-sans: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
  --rx-mono: ui-monospace, "Cascadia Mono", "SF Mono", Menlo, Consolas, monospace;
  --rx-dock-h: 96px;
  --rx-mobile-nav: var(--mobile-nav-height, 56px);

  position: relative;
  color: var(--rx-ink);
  background: transparent;
  height: 100%;
  min-height: 0;
  width: 100%;
  box-sizing: border-box;
  overflow-x: hidden;
  overflow-y: auto;
  -webkit-overflow-scrolling: touch;
  padding: 0 0 calc(var(--rx-dock-h) + 24px);
}

.page-glow {
  pointer-events: none;
  position: absolute;
  inset: 0 0 auto;
  height: 460px;
  background: radial-gradient(ellipse at top, rgba(255, 252, 246, 0.72), transparent 66%);
  z-index: 0;
}

.desktop-only { display: block; }

/* —— Header —— */
.rx-header {
  position: relative;
  z-index: 20;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  max-width: 1440px;
  margin: 0 auto;
  padding: 18px 20px 10px;
  flex-wrap: wrap;
}

.brand {
  display: flex;
  align-items: center;
  gap: 12px;
  border: 0;
  background: transparent;
  color: inherit;
  cursor: pointer;
  padding: 0;
  text-align: left;
}
.brand-mark {
  width: 44px;
  height: 44px;
  border-radius: 16px;
  display: grid;
  place-items: center;
  color: #f5ead8;
  border: 1px solid #4e4133;
  background: linear-gradient(145deg, #514334, #30281f);
  box-shadow: 0 10px 20px -12px rgba(63, 51, 39, 0.8), inset 0 1px 0 rgba(255, 255, 255, 0.2);
}
.brand-cn {
  display: block;
  font-family: var(--rx-sans);
  font-size: 19px;
  font-weight: 700;
  letter-spacing: 0.12em;
  color: var(--rx-ink);
}
.brand-en {
  display: block;
  margin-top: 2px;
  font-size: 8px;
  font-weight: 600;
  letter-spacing: 0.3em;
  text-transform: uppercase;
  color: var(--rx-muted-soft);
}

.pill-nav {
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 6px;
  border-radius: 999px;
  border: 1px solid var(--rx-line);
  background: color-mix(in srgb, var(--rx-cream) 82%, transparent);
  box-shadow: 0 8px 24px -18px rgba(66, 49, 32, 0.55);
  backdrop-filter: blur(8px);
}
.pill {
  border: 0;
  border-radius: 999px;
  padding: 8px 16px;
  font-family: var(--rx-sans);
  font-size: 13px;
  font-weight: 600;
  letter-spacing: 0.04em;
  color: var(--rx-muted);
  background: transparent;
  cursor: pointer;
  transition: background 0.18s ease, color 0.18s ease, box-shadow 0.18s ease;
}
.pill:hover { background: color-mix(in srgb, var(--rx-cream-deep) 80%, transparent); color: var(--rx-ink); }
.pill.active {
  background: var(--rx-wood);
  color: #f8f0e3;
  box-shadow: 0 4px 12px rgba(62, 52, 41, 0.24);
}

/* 暗黑：轨道更深、选中用琥珀高亮，避免与木色底糊成一片 */
html[data-theme="dark"] .pill-nav {
  border-color: rgba(216, 201, 180, 0.16);
  background: rgba(22, 18, 14, 0.72);
  box-shadow:
    inset 0 1px 0 rgba(255, 255, 255, 0.04),
    0 10px 28px -18px rgba(0, 0, 0, 0.7);
}
html[data-theme="dark"] .pill {
  color: rgba(201, 191, 173, 0.55);
}
html[data-theme="dark"] .pill:hover {
  background: rgba(74, 63, 50, 0.55);
  color: #f3ebdc;
}
html[data-theme="dark"] .pill.active {
  background: linear-gradient(180deg, #c46742 0%, #a94e31 100%);
  color: #fff7e9;
  box-shadow:
    0 4px 14px -4px rgba(169, 78, 49, 0.72),
    inset 0 1px 0 rgba(255, 255, 255, 0.22);
}
html[data-theme="dark"] .pill.active:hover {
  background: linear-gradient(180deg, #c96f4c 0%, #b35a35 100%);
  color: #fff7e9;
}
html[data-theme="dark"] .signal-pill {
  border-color: rgba(216, 201, 180, 0.28);
  background: rgba(36, 30, 24, 0.92);
  color: #f3ebdc;
}
html[data-theme="dark"] .signal-pill.live { color: #9dca9a; }
html[data-theme="dark"] .signal-pill.buffering { color: #e0b35a; }

.header-meta {
  display: flex;
  align-items: center;
  gap: 12px;
  margin-left: auto;
}
.signal-pill {
  display: flex;
  align-items: center;
  gap: 7px;
  border-radius: 999px;
  border: 1px solid var(--rx-line);
  background: color-mix(in srgb, var(--rx-cream) 88%, transparent);
  padding: 8px 14px;
  font-size: 12px;
  font-weight: 600;
  letter-spacing: 0.02em;
  line-height: 1.2;
  color: var(--rx-ink);
  -webkit-font-smoothing: antialiased;
  text-rendering: optimizeLegibility;
}
.signal-pill.live { color: #3f6b45; }
.signal-pill.buffering { color: #9a6a1e; }
.clock-block { text-align: right; }
.clock {
  margin: 0;
  font-family: var(--rx-mono);
  font-size: 12px;
  font-weight: 500;
  letter-spacing: 0.08em;
  color: var(--rx-ink);
}
.clock-label {
  margin: 2px 0 0;
  font-size: 8px;
  letter-spacing: 0.2em;
  text-transform: uppercase;
  color: var(--rx-muted-soft);
}
.fs-actions {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.fs-chip {
  box-sizing: border-box;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 40px;
  height: 40px;
  margin: 0;
  padding: 0;
  border-radius: 999px;
  border: 1px solid var(--rx-line);
  background: color-mix(in srgb, var(--rx-cream) 88%, transparent);
  color: var(--rx-ink);
  line-height: 0;
  font-size: 0;
  cursor: pointer;
  box-shadow: var(--panel-inset, inset 0 1px 0 rgba(255,255,255,0.5));
}
.fs-chip:hover { background: var(--rx-cream-deep); }
.fs-chip.active {
  border-color: rgba(169, 78, 49, 0.45);
  background: color-mix(in srgb, var(--rx-accent) 16%, var(--rx-cream));
  color: var(--rx-accent-deep, #8a3d2e);
}
.fs-chip svg {
  display: block;
  width: 16px;
  height: 16px;
  flex-shrink: 0;
}
.back-chip {
  height: 40px;
  padding: 0 14px;
  border-radius: 999px;
  border: 1px solid var(--rx-line);
  background: color-mix(in srgb, var(--rx-cream) 88%, transparent);
  color: var(--rx-ink);
  font-size: 11px;
  letter-spacing: 0.06em;
  cursor: pointer;
  box-shadow: var(--panel-inset, inset 0 1px 0 rgba(255,255,255,0.5));
}
.back-chip:hover { background: var(--rx-cream-deep); }

/* 网页全屏：盖住侧栏 / 移动底栏；主区+播放坞一体铺满，避免中间大块空洞 */
.radio-page.is-page-fullscreen,
.radio-page:fullscreen,
.radio-page:-webkit-full-screen {
  position: fixed;
  inset: 0;
  z-index: 9600;
  width: 100vw;
  height: 100vh;
  height: 100dvh;
  max-width: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  background:
    radial-gradient(ellipse at top, rgba(255, 252, 246, 0.55), transparent 62%),
    var(--rx-bg, var(--bg));
  overflow: hidden;
}
.radio-page.is-page-fullscreen .rx-main,
.radio-page:fullscreen .rx-main,
.radio-page:-webkit-full-screen .rx-main {
  flex: 1 1 auto;
  min-height: 0;
  width: 100%;
  max-width: 1440px;
  margin: 0 auto;
  padding: 16px 40px 12px;
  overflow: auto;
  -webkit-overflow-scrolling: touch;
  box-sizing: border-box;
}
.radio-page.is-page-fullscreen .rx-footer,
.radio-page:fullscreen .rx-footer,
.radio-page:-webkit-full-screen .rx-footer {
  display: none;
}
.radio-page.is-page-fullscreen .rx-dock,
.radio-page:fullscreen .rx-dock,
.radio-page:-webkit-full-screen .rx-dock {
  position: relative;
  left: auto;
  right: auto;
  bottom: auto;
  flex: 0 0 auto;
  width: 100%;
  max-width: 1440px;
  margin: 0 auto;
  padding: 0 40px calc(14px + env(safe-area-inset-bottom, 0px));
  z-index: 20;
  box-sizing: border-box;
}
.radio-page.is-page-fullscreen .dock-inner,
.radio-page:fullscreen .dock-inner,
.radio-page:-webkit-full-screen .dock-inner {
  max-width: none;
  margin: 0;
  border-radius: 18px;
}
.radio-page.is-page-fullscreen .hero,
.radio-page:fullscreen .hero,
.radio-page:-webkit-full-screen .hero {
  padding-top: 4px;
  padding-bottom: 10px;
}
/* 全屏精简顶栏：只留电台内 Tab，可继续切换页面 */
.rx-header.is-fs-compact {
  flex: 0 0 auto;
  justify-content: center;
  padding: calc(10px + env(safe-area-inset-top, 0px)) 72px 8px 20px;
  max-width: none;
  width: 100%;
  box-sizing: border-box;
  z-index: 30;
}
.rx-header.is-fs-compact .brand,
.rx-header.is-fs-compact .header-meta {
  display: none !important;
}
.rx-header.is-fs-compact .pill-nav {
  margin: 0;
}
.fs-float {
  position: fixed;
  top: calc(10px + env(safe-area-inset-top, 0px));
  right: calc(12px + env(safe-area-inset-right, 0px));
  z-index: 9700;
  display: inline-flex;
  align-items: center;
  gap: 8px;
}
.fs-float-btn {
  box-sizing: border-box;
  width: 40px;
  height: 40px;
  margin: 0;
  padding: 0;
  border-radius: 12px;
  border: 1px solid rgba(216, 201, 180, 0.28);
  background: rgba(28, 24, 20, 0.78);
  color: #f3ebdc;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  line-height: 0;
  font-size: 0;
  cursor: pointer;
  backdrop-filter: blur(10px);
  box-shadow: 0 10px 24px -14px rgba(0, 0, 0, 0.7);
}
.fs-float-btn svg {
  display: block;
  width: 18px;
  height: 18px;
  flex-shrink: 0;
}
.fs-float-btn:hover {
  background: rgba(58, 49, 40, 0.92);
}
.fs-float-btn.active {
  border-color: rgba(179, 90, 53, 0.55);
  color: #f0a58a;
}
html[data-theme="dark"] .radio-page.is-page-fullscreen,
html[data-theme="dark"] .radio-page:fullscreen,
html[data-theme="dark"] .radio-page:-webkit-full-screen {
  background:
    radial-gradient(ellipse at top, rgba(58, 49, 40, 0.55), transparent 62%),
    var(--rx-bg, var(--bg));
}
html[data-theme="dark"] .fs-chip {
  border-color: rgba(216, 201, 180, 0.28);
  background: rgba(36, 30, 24, 0.92);
  color: #f3ebdc;
}
html[data-theme="dark"] .fs-chip:hover {
  background: rgba(58, 49, 40, 0.98);
}
html[data-theme="dark"] .fs-chip.active {
  border-color: rgba(179, 90, 53, 0.55);
  background: rgba(179, 90, 53, 0.18);
  color: #f0a58a;
}

.dot {
  display: inline-block;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: #a9977f;
  flex-shrink: 0;
}
.dot.on, .dot.live, .live-dot.on { background: var(--rx-accent); box-shadow: 0 0 0 3px rgba(179, 90, 53, 0.12); }
.dot.green { background: #6f8766; box-shadow: 0 0 0 3px rgba(111, 135, 102, 0.12); }
.dot.gold { background: #cfb282; }
.dot.buf { background: #c48a2e; animation: blink-buf 0.9s ease-in-out infinite; }
.live-dot {
  display: inline-block;
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: #b7a48c;
  margin-right: 6px;
  vertical-align: middle;
}

/* —— Main —— */
.rx-main {
  position: relative;
  z-index: 10;
  max-width: 1440px;
  margin: 0 auto;
  padding: 8px 20px 40px;
}

.page-toast {
  margin: 0 0 12px;
  padding: 10px 14px;
  border-radius: 999px;
  background: var(--rx-wood);
  color: #f8f0e2;
  font-size: 12px;
  width: fit-content;
}
.page-toast.err { background: #6b3a2c; }

.eyebrow, .eyebrow.light {
  display: flex;
  align-items: center;
  gap: 12px;
}
.eyebrow p, .eyebrow-sm {
  margin: 0;
  font-size: 12px;
  font-weight: 600;
  letter-spacing: 0.18em;
  text-transform: uppercase;
  color: var(--rx-muted-soft);
}
.eyebrow.light p { color: #c6b99f; }
.eyebrow-line {
  width: 40px;
  height: 1px;
  background: color-mix(in srgb, var(--rx-muted-soft) 70%, var(--rx-accent));
  flex-shrink: 0;
}
.eyebrow.light .eyebrow-line { background: #a79272; }
.eyebrow-sm { letter-spacing: 0.26em; }

.hero {
  display: flex;
  justify-content: space-between;
  gap: 28px;
  align-items: flex-end;
  padding: 16px 0 28px;
  flex-wrap: wrap;
}
.hero-copy { max-width: 760px; }
.hero-title, .tab-title {
  margin: 16px 0 0;
  font-family: var(--rx-sans);
  font-size: clamp(32px, 5vw, 56px);
  line-height: 1.2;
  letter-spacing: 0.04em;
  font-weight: 700;
  color: var(--rx-ink);
}
.hero-title em {
  font-style: normal;
  color: var(--rx-accent-deep);
}
.tab-title.light { color: #f4ebdc; }
.hero-lead {
  margin: 18px 0 0;
  max-width: 570px;
  font-size: 15px;
  line-height: 1.75;
  letter-spacing: 0.01em;
  color: var(--rx-muted);
}
.hero-stats {
  display: flex;
  gap: 28px;
  border-left: 1px solid var(--rx-line);
  padding-left: 24px;
}
.stat-num {
  margin: 0;
  font-family: var(--rx-sans);
  font-size: 30px;
  font-weight: 700;
  line-height: 1;
  color: var(--rx-ink);
}
.stat-num.accent { color: var(--rx-accent-deep); }
.stat-label {
  margin: 8px 0 0;
  font-size: 13px;
  letter-spacing: 0.06em;
  color: var(--rx-muted);
}

/* —— Receiver —— */
.receiver-grid {
  display: grid;
  grid-template-columns: minmax(0, 1.35fr) minmax(0, 1fr);
  gap: 24px;
  align-items: stretch;
}

.device-wrap {
  position: relative;
  min-width: 0;
  height: 100%;
  display: flex;
  flex-direction: column;
}
.device-shadow {
  position: absolute;
  left: 64px;
  right: 64px;
  bottom: -20px;
  height: 56px;
  border-radius: 50%;
  background: rgba(109, 82, 55, 0.25);
  filter: blur(24px);
}
.device-chassis {
  position: relative;
  flex: 1;
  display: flex;
  flex-direction: column;
  border-radius: 32px;
  border: 1px solid rgba(255, 250, 240, 0.9);
  background: linear-gradient(150deg, #f6efe2 0%, #e5d7c1 56%, #d4c1a5 100%);
  padding: 8px;
  box-shadow:
    0 44px 70px -38px rgba(74, 54, 34, 0.9),
    0 12px 24px -18px rgba(74, 54, 34, 0.45);
}
.device-foot {
  position: absolute;
  bottom: -12px;
  width: 64px;
  height: 20px;
  border-radius: 0 0 16px 16px;
  background: #3d3227;
  box-shadow: 0 5px 8px rgba(57, 41, 26, 0.35);
}
.device-foot.left { left: 56px; }
.device-foot.right { right: 56px; }

.device-face {
  position: relative;
  flex: 1;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  border-radius: 24px;
  border: 1px solid rgba(197, 176, 146, 0.75);
  background: linear-gradient(140deg, #f9f3e8, #ecdfca 58%, #e8dac4);
  padding: 8px 12px 8px;
  box-shadow:
    inset 0 2px 2px rgba(255, 255, 255, 0.95),
    inset 0 -5px 18px rgba(117, 92, 62, 0.13);
  min-height: 0;
}
.device-grain {
  pointer-events: none;
  position: absolute;
  inset: 0;
  opacity: 0.2;
  background: repeating-linear-gradient(
    112deg,
    rgba(255, 255, 255, 0.12) 0,
    rgba(255, 255, 255, 0.12) 1px,
    transparent 1px,
    transparent 7px
  );
}
.device-top {
  position: relative;
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding-bottom: 4px;
}
.device-brand { display: flex; align-items: center; gap: 12px; }
.mini-knob {
  width: 32px;
  height: 32px;
  border-radius: 50%;
  display: grid;
  place-items: center;
  color: #6f5a43;
  border: 1px solid #b9a487;
  background: #eee1cf;
  box-shadow: inset 0 1px 1px #fff, 0 2px 4px rgba(103, 80, 55, 0.15);
}
.device-brand-en {
  margin: 0;
  font-size: 8px;
  font-weight: 600;
  letter-spacing: 0.32em;
  text-transform: uppercase;
  color: #92785b;
}
.device-model {
  margin: 2px 0 0;
  font-size: 10px;
  font-weight: 500;
  letter-spacing: 0.24em;
  color: #574637;
}
.on-air-tag {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 8px;
  font-weight: 600;
  letter-spacing: 0.22em;
  text-transform: uppercase;
  color: #806a51;
}
.on-air-tag .dot { background: #a9977f; }
.on-air-tag.live .dot {
  background: #a94e32;
  box-shadow: 0 0 0 3px rgba(169, 78, 50, 0.12), 0 0 10px rgba(169, 78, 50, 0.38);
}
.on-air-tag.buffering .dot {
  background: #c48a2e;
  animation: blink-buf 0.9s ease-in-out infinite;
}

.device-body {
  position: relative;
  flex: 1;
  display: grid;
  grid-template-columns: minmax(120px, 0.88fr) minmax(0, 1.12fr);
  gap: 10px;
  min-height: 0;
}

.speaker { position: relative; min-height: 124px; height: 100%; }
.speaker-frame {
  position: relative;
  height: 100%;
  min-height: 124px;
  overflow: hidden;
  border-radius: 20px;
  border: 1px solid #b19674;
  background: linear-gradient(135deg, #c4ad8d, #ac9474);
  padding: 10px;
  box-shadow: inset 0 2px 2px rgba(255, 255, 255, 0.36), 0 16px 28px -16px rgba(65, 45, 28, 0.68);
}
.speaker-mesh {
  height: 100%;
  min-height: 108px;
  border-radius: 13px;
  border: 1px solid #6b5947;
  background:
    radial-gradient(circle at center, #251f19 1.15px, transparent 1.45px) 0 0 / 7px 7px,
    #3b3228;
  box-shadow: inset 0 12px 32px rgba(0, 0, 0, 0.78), inset 0 0 70px rgba(0, 0, 0, 0.58);
}
.speaker-badge {
  position: absolute;
  left: 22px;
  top: 22px;
  border-radius: 999px;
  border: 1px solid rgba(244, 231, 213, 0.25);
  background: rgba(32, 26, 21, 0.45);
  padding: 4px 10px;
  font-size: 7px;
  letter-spacing: 0.25em;
  text-transform: uppercase;
  color: rgba(231, 211, 185, 0.7);
  backdrop-filter: blur(4px);
}
.speaker-foot {
  position: absolute;
  right: 22px;
  bottom: 22px;
  text-align: right;
  color: rgba(234, 215, 189, 0.8);
}
.speaker-foot p {
  margin: 0;
  font-family: var(--rx-serif);
  font-size: 13px;
  letter-spacing: 0.18em;
}
.speaker-foot span {
  display: block;
  margin-top: 4px;
  font-size: 7px;
  letter-spacing: 0.26em;
  text-transform: uppercase;
  color: rgba(200, 180, 155, 0.55);
}
.stay-chip {
  position: absolute;
  left: 50%;
  bottom: -4px;
  transform: translateX(-50%);
  display: flex;
  align-items: center;
  gap: 6px;
  border-radius: 999px;
  border: 1px solid #ccbba4;
  background: #f1e6d6;
  padding: 5px 12px;
  font-size: 12px;
  letter-spacing: 0.04em;
  color: #8c7358;
  box-shadow: 0 3px 7px rgba(90, 68, 45, 0.18);
  white-space: nowrap;
}
.stay-chip .dot { background: var(--rx-accent); width: 4px; height: 4px; }

.controls {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
  min-height: 0;
  height: 100%;
}

.lcd {
  position: relative;
  overflow: hidden;
  border-radius: 16px;
  border: 1px solid #202a22;
  background: linear-gradient(150deg, #4b5948, #2a342c 72%);
  padding: 8px 10px;
  color: var(--rx-lcd-text);
  box-shadow:
    0 2px 0 rgba(255, 255, 255, 0.46),
    inset 0 4px 14px rgba(0, 0, 0, 0.64),
    inset 0 -1px 0 rgba(255, 255, 255, 0.06);
  opacity: 0.78;
  transition: opacity 0.2s ease;
}
.lcd.on { opacity: 1; }
.lcd.buffering {
  box-shadow:
    0 2px 0 rgba(255, 255, 255, 0.46),
    inset 0 4px 14px rgba(0, 0, 0, 0.64),
    0 0 18px rgba(216, 195, 143, 0.18);
}
.lcd-scan {
  pointer-events: none;
  position: absolute;
  inset: 0;
  background: repeating-linear-gradient(
    0deg,
    rgba(255, 255, 255, 0.027) 0,
    rgba(255, 255, 255, 0.027) 1px,
    transparent 1px,
    transparent 4px
  );
}
.lcd-top {
  position: relative;
  z-index: 1;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.lcd-ch {
  font-family: var(--rx-mono);
  font-size: 9px;
  letter-spacing: 0.2em;
  color: #b3c2a6;
}
.lcd-mode {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  min-width: 3.6em;
  border-radius: 999px;
  border: 1px solid rgba(216, 195, 143, 0.25);
  background: rgba(216, 195, 143, 0.1);
  padding: 2px 8px;
  font-size: 10px;
  font-weight: 600;
  letter-spacing: 0.06em;
  color: #e4d5a8;
  box-sizing: border-box;
}
.lcd-mode.live { animation: blink-live 1.2s step-end infinite; }
.lcd-mode.buf {
  color: #ffe08a;
  border-color: rgba(255, 224, 138, 0.45);
  background: rgba(255, 224, 138, 0.12);
  animation: blink-buf 0.9s ease-in-out infinite;
}
.lcd-mid {
  position: relative;
  z-index: 1;
  margin: 2px 0 0;
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 10px;
  min-width: 0;
}
.lcd-title {
  margin: 0;
  min-width: 0;
  flex: 1 1 auto;
  font-family: var(--rx-serif);
  font-size: 18px;
  line-height: 1.2;
  letter-spacing: 0.03em;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  text-shadow: 0 0 10px rgba(226, 236, 202, 0.25);
}
.lcd-tune {
  margin: 0;
  flex: 0 0 auto;
  font-size: 12px;
  font-weight: 600;
  letter-spacing: 0.08em;
  line-height: 1.2;
  color: #ffe08a;
  text-shadow: 0 0 10px rgba(255, 224, 138, 0.35);
  white-space: nowrap;
  animation: lcd-tune-pulse 1.1s ease-in-out infinite;
}
.lcd-tune-dots {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  margin-left: 6px;
  vertical-align: middle;
}
.lcd-tune-dots i {
  width: 3px;
  height: 3px;
  border-radius: 50%;
  background: currentColor;
  opacity: 0.25;
  animation: lcd-tune-dot 1.05s ease-in-out infinite;
}
.lcd-tune-dots i:nth-child(2) { animation-delay: 0.18s; }
.lcd-tune-dots i:nth-child(3) { animation-delay: 0.36s; }
@keyframes lcd-tune-pulse {
  0%, 100% { opacity: 0.72; }
  50% { opacity: 1; }
}
@keyframes lcd-tune-dot {
  0%, 100% { opacity: 0.2; transform: translateY(0); }
  40% { opacity: 1; transform: translateY(-1px); }
}
.lcd-bottom {
  position: relative;
  z-index: 1;
  margin-top: 4px;
  display: flex;
  align-items: flex-end;
  justify-content: space-between;
  gap: 12px;
}
.lcd-freq {
  font-family: var(--rx-mono);
  font-size: 9px;
  letter-spacing: 0.16em;
  color: #d9cba4;
}

.signal-bars {
  display: flex;
  align-items: flex-end;
  gap: 2px;
  min-width: 100px;
  height: 20px;
}
.signal-bars i {
  flex: 1 1 0;
  min-width: 2px;
  border-radius: 999px;
  background: rgba(216, 229, 189, 0.8);
  transition: height 0.12s ease;
}
.signal-bars.tall {
  height: 26px;
  min-width: 0;
}
.signal-bars.tall i { background: rgba(163, 78, 49, 0.7); }
.signal-bars.sm { height: 20px; min-width: 72px; }
.signal-bars.sm i { background: rgba(179, 90, 53, 0.7); }
.lcd-bars { height: 20px; min-width: 100px; }

.slider-block { min-width: 0; }
.slider-head {
  display: flex;
  justify-content: space-between;
  margin-bottom: 8px;
  font-size: 9px;
  font-weight: 500;
  letter-spacing: 0.17em;
  text-transform: uppercase;
  color: #80694f;
}
.slider-val {
  font-family: var(--rx-mono);
  font-size: 10px;
  font-weight: 600;
  letter-spacing: normal;
  text-transform: none;
  color: #403328;
}
.slider-track-wrap { position: relative; padding: 2px 0 4px; }
.slider-ticks {
  display: flex;
  justify-content: space-between;
  margin-top: 6px;
  padding: 0 2px;
}
.slider-ticks i {
  width: 1px;
  height: 6px;
  background: rgba(143, 119, 90, 0.35);
}

.phys-slider {
  -webkit-appearance: none;
  appearance: none;
  width: 100%;
  height: 14px;
  border-radius: 999px;
  border: 1px solid #b9a181;
  background: #d8c7af;
  box-shadow: inset 0 2px 4px rgba(84, 63, 43, 0.3), 0 1px 0 rgba(255, 255, 255, 0.65);
  outline: none;
  cursor: pointer;
}
.phys-slider.vol { height: 10px; }
.phys-slider:disabled { opacity: 0.45; cursor: not-allowed; }
.phys-slider::-webkit-slider-thumb {
  -webkit-appearance: none;
  appearance: none;
  width: 20px;
  height: 32px;
  border-radius: 6px;
  border: 1px solid #ac9270;
  background: linear-gradient(180deg, #fffaf0, #ddcdb4);
  box-shadow: 0 2px 5px rgba(80, 60, 40, 0.38), inset 0 1px 0 #fff;
  cursor: grab;
}
.phys-slider.vol::-webkit-slider-thumb {
  width: 20px;
  height: 20px;
  border-radius: 50%;
}
.phys-slider::-moz-range-thumb {
  width: 20px;
  height: 32px;
  border-radius: 6px;
  border: 1px solid #ac9270;
  background: linear-gradient(180deg, #fffaf0, #ddcdb4);
  box-shadow: 0 2px 5px rgba(80, 60, 40, 0.38);
  cursor: grab;
}
.phys-slider.vol::-moz-range-thumb {
  width: 20px;
  height: 20px;
  border-radius: 50%;
}

.phys-keys {
  display: grid;
  grid-template-columns: 1fr 1.2fr 1fr 1fr;
  gap: 8px;
  margin-top: auto;
  padding-top: 4px;
}
.phys-key {
  height: 44px;
  border: 1px solid #c4b092;
  border-radius: 14px;
  color: #5b4938;
  background: linear-gradient(180deg, #fcf7ed, #e5d6bf);
  box-shadow:
    0 4px 0 #c7b69e,
    0 7px 12px -7px rgba(78, 57, 37, 0.55),
    inset 0 1px 0 #fff;
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 0;
  transition: transform 0.08s ease, filter 0.08s ease;
}
.phys-key:hover:not(:disabled) { filter: brightness(1.03); }
.phys-key:active:not(:disabled) {
  transform: translateY(2px);
  box-shadow: 0 2px 0 #c7b69e, inset 0 1px 2px rgba(112, 88, 60, 0.16);
}
.phys-key:disabled { opacity: 0.4; cursor: not-allowed; }
.phys-key.primary {
  color: #fff7e9;
  border-color: #9d4328;
  background: linear-gradient(180deg, #c46742, #a94a2d);
  box-shadow:
    0 4px 0 #8e3c24,
    0 9px 16px -7px rgba(140, 58, 34, 0.62),
    inset 0 1px 0 rgba(255, 255, 255, 0.28);
}
.phys-key.primary.active {
  box-shadow:
    0 4px 0 #8e3c24,
    0 0 0 2px rgba(179, 90, 53, 0.25),
    0 9px 16px -7px rgba(140, 58, 34, 0.62);
}
.phys-key.primary.buffering { animation: phys-buf-pulse 1.2s ease-in-out infinite; }
.phys-spin {
  width: 22px;
  height: 22px;
  border-radius: 50%;
  border: 2px solid rgba(255, 255, 255, 0.35);
  border-top-color: #fff;
  animation: phys-spin 0.7s linear infinite;
}
.phys-spin.light { border-color: rgba(255, 247, 233, 0.35); border-top-color: #fff7e9; }

.device-bottom {
  position: relative;
  margin-top: 18px;
  padding-top: 12px;
  border-top: 1px solid rgba(211, 195, 173, 0.8);
  display: flex;
  justify-content: space-between;
  gap: 12px;
  font-size: 7px;
  letter-spacing: 0.2em;
  text-transform: uppercase;
  color: #9a856b;
}
.device-bottom span { display: inline-flex; align-items: center; gap: 6px; }

/* —— Info panel —— */
.info-panel {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  border-radius: 32px;
  border: 1px solid #d5c5b0;
  background: linear-gradient(150deg, #f8f2e7 0%, #efe4d2 100%);
  padding: 12px 16px;
  box-shadow:
    0 44px 70px -38px rgba(74, 54, 34, 0.72),
    0 12px 24px -18px rgba(74, 54, 34, 0.35),
    inset 0 1px 0 rgba(255, 255, 255, 0.85);
  min-width: 0;
  box-sizing: border-box;
}
.info-head { margin-bottom: 4px; }
.info-brand { display: flex; gap: 16px; align-items: flex-start; min-width: 0; }
.info-avatar {
  width: 52px;
  height: 52px;
  border-radius: 21px;
  overflow: hidden;
  flex-shrink: 0;
  display: grid;
  place-items: center;
  text-align: center;
  color: #fff4e2;
  border: 1px solid #a85536;
  background: linear-gradient(145deg, #c36b44, #9b4028);
  box-shadow: 0 14px 22px -16px rgba(132, 55, 32, 0.8), inset 0 1px 0 rgba(255, 255, 255, 0.25);
}
.info-avatar img { width: 100%; height: 100%; object-fit: cover; }
.avatar-code {
  margin: 0;
  font-family: var(--rx-sans);
  font-size: 32px;
  font-weight: 700;
  line-height: 1;
  letter-spacing: 0.04em;
}
.info-avatar > span {
  font-size: 6px;
  letter-spacing: 0.3em;
  text-transform: uppercase;
  color: rgba(247, 217, 197, 0.8);
}
.info-copy { min-width: 0; padding-top: 4px; }
.info-live {
  margin: 0;
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 8px;
  font-weight: 600;
  letter-spacing: 0.2em;
  text-transform: uppercase;
  color: #9a7f61;
}
.info-copy h2 {
  margin: 2px 0 0;
  font-family: var(--rx-sans);
  font-size: clamp(18px, 2vw, 26px);
  line-height: 1.2;
  letter-spacing: 0.02em;
  font-weight: 700;
  color: #33281e;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.info-meta {
  margin: 6px 0 0;
  font-size: 10px;
  letter-spacing: 0.07em;
  color: #7e6a53;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.info-divider {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-top: 8px;
  padding: 8px 0;
  border-top: 1px solid #ddcfba;
  border-bottom: 1px solid #ddcfba;
}
.info-divider p {
  margin: 0;
  font-family: var(--rx-serif);
  font-size: 16px;
  letter-spacing: 0.03em;
  color: #44372b;
}
.info-divider-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
}
.info-fav-btn {
  position: relative;
  box-sizing: border-box;
  width: 34px;
  height: 34px;
  padding: 0;
  margin: 0;
  border-radius: 10px;
  border: 1px solid #d5bea8;
  background: #f3e8d8;
  color: #8f7b64;
  display: inline-grid;
  place-items: center;
  line-height: 0;
  cursor: pointer;
  transition: background 0.15s ease, color 0.15s ease, border-color 0.15s ease, transform 0.12s ease;
}
.info-fav-btn .info-fav-icon {
  display: block;
}
.info-fav-btn:hover:not(:disabled) {
  background: #efe2d1;
  border-color: #c4a88e;
  color: #a14c31;
}
.info-fav-btn.on {
  border-color: rgba(169, 78, 49, 0.45);
  background: #f4e4d8;
  color: #a94e31;
}
.info-fav-btn:disabled { opacity: 0.5; cursor: not-allowed; }
.info-fav-btn:active:not(:disabled) { transform: scale(0.94); }
.status-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  border-radius: 999px;
  border: 1px solid #d5bea8;
  background: #f3e8d8;
  padding: 4px 10px;
  font-size: 8px;
  font-weight: 600;
  letter-spacing: 0.13em;
  color: #8f7b64;
}
.status-chip.live { color: #a14c31; }
.status-chip.live .dot { background: var(--rx-accent); }
.status-chip.buffering { color: #c48a2e; }

.info-grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 4px 20px;
  padding-top: 8px;
}
.info-cell {
  border-bottom: 1px solid #e4d9c9;
  padding-bottom: 6px;
}
.info-cell .k {
  margin: 0;
  font-size: 8px;
  letter-spacing: 0.16em;
  color: #9b8570;
}
.info-cell .v {
  margin: 6px 0 0;
  font-size: 11px;
  font-weight: 500;
  letter-spacing: 0.03em;
  color: #4b3c2e;
  display: flex;
  align-items: center;
  gap: 6px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.info-cell .v.live { color: #a34e31; }
.info-cell .v.buffering { color: #c48a2e; }

.tag-row {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 8px;
}
.tag-row.compact { margin-top: 6px; }
.tag-row.one-line {
  display: block;
  margin-top: 8px;
  min-height: 0;
  line-height: 1.2;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.tag-chip {
  border-radius: 999px;
  border: 0;
  background: rgba(130, 109, 86, 0.12);
  padding: 2px 7px;
  font-size: 9px;
  letter-spacing: 0.02em;
  line-height: 1.35;
  color: #826d56;
}
.tag-row.one-line .tag-chip {
  display: inline-block;
  vertical-align: middle;
  margin-right: 6px;
  max-width: 6.5em;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.tag-row.one-line .tag-chip:last-child { margin-right: 0; }
.tag-chip.muted {
  opacity: 0.55;
  background: transparent;
  padding-left: 0;
  padding-right: 0;
}
/* 信息面板等非卡片区域仍可用稍大的标签行间距 */
.info-panel .tag-chip,
.signal-card .tag-chip {
  border-radius: 6px;
  border: 1px solid #d6c8b5;
  background: #f4ebde;
  padding: 5px 9px;
  font-size: 10px;
  letter-spacing: 0.05em;
}
.info-panel .tag-chip.muted,
.signal-card .tag-chip.muted {
  opacity: 0.7;
  border-style: dashed;
  background: #f4ebde;
  padding: 5px 9px;
}
.homepage-link {
  display: inline-block;
  margin-top: 6px;
  font-size: 12px;
  color: var(--rx-accent-deep);
  text-decoration: none;
}
.homepage-link:hover { text-decoration: underline; }

.signal-card {
  margin-top: auto;
  border-radius: 18px;
  border: 1px solid #cdbda7;
  background: #eee4d3;
  padding: 8px 12px;
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.7);
}
.signal-card-head,
.signal-card-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  font-size: 7px;
  letter-spacing: 0.12em;
  color: #9a846c;
}
.signal-card-head p {
  margin: 0;
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 8px;
  font-weight: 600;
  letter-spacing: 0.18em;
  text-transform: uppercase;
  color: #6f5b46;
}
.signal-card-head .dot,
.signal-card-foot .dot { background: var(--rx-accent); width: 6px; height: 6px; }
.signal-card .signal-bars { margin: 4px 0; }
.signal-card-foot {
  border-top: 1px solid #d7c7b2;
  padding-top: 6px;
}
.signal-card-foot span { display: inline-flex; align-items: center; gap: 6px; }

/* —— Home lower —— */
.home-lower {
  margin-top: 28px;
  display: grid;
  grid-template-columns: minmax(0, 1.35fr) minmax(0, 1fr);
  gap: 24px;
}
.mine-preview,
.panel,
.side-card,
.dir-footer-cta {
  border-radius: 26px;
  border: 1px solid var(--rx-line);
  background: rgba(248, 242, 231, 0.85);
  padding: 20px 22px;
  box-shadow: 0 18px 40px -30px rgba(69, 50, 32, 0.64);
}
.section-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
}
.section-title {
  margin: 6px 0 0;
  font-family: var(--rx-sans);
  font-size: 23px;
  letter-spacing: 0.04em;
  color: var(--rx-ink);
  font-weight: 700;
}
.section-title span {
  margin-left: 8px;
  font-family: inherit;
  font-size: 9px;
  font-weight: 500;
  letter-spacing: 0.12em;
  color: var(--rx-muted-soft);
  vertical-align: middle;
}
/* 浅色：奶油面板内强制深色字 */
html[data-theme="light"] .mine-preview .section-title,
html[data-theme="light"] .panel .section-title,
html[data-theme="light"] .side-card .section-title,
html[data-theme="light"] .dir-footer-cta .section-title,
html[data-theme="light"] .info-panel .section-title {
  color: #3a2f25;
}
html[data-theme="light"] .mine-preview .section-title span,
html[data-theme="light"] .panel .section-title span,
html[data-theme="light"] .dir-footer-cta .section-title span {
  color: #9a8064;
}
html[data-theme="light"] .mine-preview .eyebrow-sm,
html[data-theme="light"] .panel .eyebrow-sm,
html[data-theme="light"] .side-card .eyebrow-sm,
html[data-theme="light"] .dir-footer-cta .eyebrow-sm {
  color: #9a8064;
}
.ghost-link {
  border: 1px solid #d0c0aa;
  border-radius: 999px;
  background: #f2e8da;
  padding: 8px 14px;
  font-size: 9px;
  font-weight: 500;
  letter-spacing: 0.08em;
  color: #705b45;
  cursor: pointer;
  white-space: nowrap;
}
.ghost-link:hover { background: #eee0cf; border-color: #b9a488; }

.preview-scroll {
  margin-top: 18px;
  max-height: min(320px, 42vh);
  overflow-y: auto;
  overflow-x: hidden;
  padding-right: 4px;
  scrollbar-width: thin;
  scrollbar-color: #cbbba5 transparent;
  -webkit-overflow-scrolling: touch;
}
.preview-scroll::-webkit-scrollbar { width: 5px; }
.preview-scroll::-webkit-scrollbar-thumb {
  background: #cbbba5;
  border-radius: 999px;
}
.preview-list {
  display: grid;
  gap: 10px;
  grid-template-columns: 1fr 1fr;
}
.preview-row {
  display: flex;
  align-items: center;
  gap: 12px;
  border-radius: 18px;
  border: 1px solid transparent;
  padding: 12px 14px;
  text-align: left;
  cursor: pointer;
  background: #3d332d;
  color: #f3ebdc;
  box-shadow: 0 10px 22px -18px rgba(40, 28, 18, 0.7);
  transition: transform 0.15s ease, border-color 0.15s ease, box-shadow 0.15s ease, background 0.15s ease;
}
.preview-row:hover {
  transform: translateY(-2px);
  background: #463a33;
  box-shadow: 0 14px 26px -16px rgba(40, 28, 18, 0.75);
}
.preview-row.playing {
  border-color: rgba(179, 90, 53, 0.55);
  box-shadow: 0 0 0 1px rgba(179, 90, 53, 0.25), 0 12px 22px -16px rgba(40, 28, 18, 0.7);
}
.preview-cover {
  width: 44px;
  height: 44px;
  border-radius: 12px;
  overflow: hidden;
  flex-shrink: 0;
  display: grid;
  place-items: center;
  color: #fff3de;
  font-family: var(--rx-sans);
  font-size: 14px;
  font-weight: 700;
  position: relative;
}
.preview-cover img { width: 100%; height: 100%; object-fit: cover; }
.preview-copy { min-width: 0; flex: 1; }
.preview-name {
  display: block;
  font-size: 11px;
  font-weight: 500;
  letter-spacing: 0.03em;
  color: #f6eee2;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.preview-meta {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-top: 4px;
  font-size: 8px;
  letter-spacing: 0.06em;
  color: #b7a892;
}
.preview-meta .dot {
  width: 4px;
  height: 4px;
  background: var(--rx-accent);
  flex-shrink: 0;
}
.preview-play { color: #c4b49d; font-size: 12px; flex-shrink: 0; }
.preview-row:hover .preview-play { color: #e8dcc8; }

.dir-cta {
  position: relative;
  overflow: hidden;
  border: 0;
  border-radius: 26px;
  background: var(--rx-dark);
  color: #f2eadb;
  padding: 22px 24px;
  text-align: left;
  cursor: pointer;
  box-shadow: 0 24px 45px -30px rgba(35, 40, 31, 0.95);
  transition: transform 0.2s ease, box-shadow 0.2s ease;
}
.dir-cta:hover {
  transform: translateY(-4px);
  box-shadow: 0 30px 55px -28px rgba(35, 40, 31, 1);
}
.dir-cta-rings {
  pointer-events: none;
  position: absolute;
  right: -80px;
  top: -96px;
  width: 256px;
  height: 256px;
  border-radius: 50%;
  border: 1px solid rgba(216, 201, 166, 0.1);
  box-shadow: 0 0 0 56px rgba(216, 201, 166, 0.05);
}
.dir-cta-top {
  position: relative;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}
.dir-cta-top p {
  margin: 0;
  font-size: 12px;
  font-weight: 600;
  letter-spacing: 0.16em;
  text-transform: uppercase;
  color: #c7b99f;
}
.dir-cta-top span {
  border-radius: 999px;
  border: 1px solid rgba(200, 185, 151, 0.2);
  background: rgba(200, 185, 151, 0.1);
  padding: 6px 12px;
  font-size: 13px;
  letter-spacing: 0.04em;
  color: #e1d4b9;
}
.dir-cta h2 {
  position: relative;
  margin: 16px 0 0;
  max-width: 360px;
  font-family: var(--rx-sans);
  font-size: 26px;
  line-height: 1.35;
  letter-spacing: 0.02em;
  font-weight: 700;
  color: #f4ebdc;
}
.dir-cta-lead {
  position: relative;
  margin: 12px 0 0;
  max-width: 380px;
  font-size: 14px;
  line-height: 1.7;
  letter-spacing: 0.01em;
  color: #d4c8b4;
}
.dir-cta-tags {
  position: relative;
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 18px;
}
.dir-cta-tags span {
  border-radius: 999px;
  border: 1px solid rgba(221, 208, 181, 0.15);
  background: rgba(241, 232, 215, 0.1);
  padding: 6px 12px;
  font-size: 13px;
  letter-spacing: 0.02em;
  color: #ded1b8;
}
.dir-cta-foot {
  position: relative;
  margin-top: 18px;
  padding-top: 14px;
  border-top: 1px solid rgba(241, 232, 215, 0.1);
  display: flex;
  align-items: flex-end;
  justify-content: space-between;
  gap: 12px;
  font-size: 14px;
  font-weight: 600;
  letter-spacing: 0.04em;
  color: #e6d9c1;
}
.mini-bars {
  display: flex;
  align-items: flex-end;
  gap: 4px;
  height: 28px;
}
.mini-bars i {
  width: 1px;
  background: rgba(213, 197, 168, 0.35);
}
.mini-bars i:nth-child(1) { height: 12px; }
.mini-bars i:nth-child(2) { height: 20px; }
.mini-bars i:nth-child(3) { height: 8px; }
.mini-bars i:nth-child(4) { height: 24px; }
.mini-bars i:nth-child(5) { height: 16px; }
.mini-bars i:nth-child(6) { height: 28px; }
.mini-bars i:nth-child(7) { height: 12px; }
.mini-bars i:nth-child(8) { height: 20px; }

/* —— Mine / Directory tabs —— */
.tab-hero {
  display: flex;
  justify-content: space-between;
  gap: 24px;
  align-items: flex-end;
  padding: 12px 0 24px;
  flex-wrap: wrap;
}
.tab-actions { display: flex; flex-wrap: wrap; gap: 10px; }

.btn-ghost,
.btn-accent,
.btn-play {
  border-radius: 999px;
  font-size: 10px;
  font-weight: 500;
  letter-spacing: 0.06em;
  cursor: pointer;
  transition: transform 0.12s ease, background 0.12s ease, border-color 0.12s ease;
}
.btn-ghost {
  border: 1px solid #cdbca6;
  background: rgba(247, 240, 228, 0.75);
  color: #6c5844;
  padding: 10px 16px;
}
.btn-ghost.sm {
  border-radius: 10px;
  padding: 10px 14px;
  font-size: 11px;
}
.btn-ghost.sm.is-saved {
  border-color: rgba(108, 88, 68, 0.55);
  background: #3d342c;
  color: #f4ebe0;
}
.btn-ghost.sm.is-saved:hover:not(:disabled) {
  border-color: rgba(169, 78, 49, 0.55);
  background: rgba(169, 78, 49, 0.16);
  color: #8a3d2e;
}
.btn-ghost.danger {
  color: #9a4a3a;
  border-color: rgba(169, 78, 49, 0.45);
  background: rgba(169, 78, 49, 0.08);
}
.btn-ghost.danger:hover:not(:disabled) {
  background: rgba(169, 78, 49, 0.16);
  border-color: rgba(169, 78, 49, 0.65);
  color: #8a3d2e;
}
.btn-ghost:hover { background: #f2e7d8; border-color: #b9a488; }
.btn-accent {
  border: 1px solid #9d4328;
  background: linear-gradient(180deg, #c46742, #a94a2d);
  color: #fff7e9;
  padding: 10px 16px;
  box-shadow: 0 8px 16px -9px rgba(140, 58, 34, 0.75), inset 0 1px 0 rgba(255, 255, 255, 0.25);
}
.btn-accent:hover { transform: translateY(-1px); }
.btn-accent:disabled,
.btn-ghost:disabled,
.btn-play:disabled { opacity: 0.55; cursor: not-allowed; transform: none; }
.btn-play {
  border: 0;
  border-radius: 10px;
  background: var(--rx-accent-deep);
  color: #fff7e9;
  padding: 10px 14px;
  font-size: 11px;
  box-shadow: 0 4px 8px -5px rgba(137, 57, 33, 0.8);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  line-height: 1;
}
.btn-play svg {
  display: block;
  flex-shrink: 0;
}
.btn-play .icon-play {
  transform: translateX(0.5px);
}
.btn-play:hover { background: #97462c; }

.mine-layout {
  display: grid;
  grid-template-columns: 200px minmax(0, 1fr);
  gap: 20px;
  align-items: start;
}
.mine-side {
  position: sticky;
  top: 12px;
}
.side-card {
  display: flex;
  flex-direction: column;
  gap: 18px;
  min-height: 0;
}
.side-count {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.side-count .big {
  margin: 0;
  font-family: var(--rx-sans);
  font-size: 72px;
  font-weight: 700;
  line-height: 0.9;
  letter-spacing: -0.04em;
  color: #3a2e24;
}
.side-count-copy {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin: 0;
}
.side-count-label {
  font-size: 12px;
  letter-spacing: 0.08em;
  color: #5d4937;
}
.side-count-hint {
  font-size: 10px;
  letter-spacing: 0.12em;
  color: #a34e31;
}
.panel-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 16px;
  padding-bottom: 14px;
  border-bottom: 1px solid #dfd2c0;
  flex-wrap: wrap;
}
.panel-toolbar-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
}
.btn-ghost.sm.danger {
  color: #a34e31;
  border-color: rgba(163, 78, 49, 0.45);
  background: rgba(163, 78, 49, 0.08);
}
.btn-ghost.sm.danger:hover:not(:disabled) {
  color: #8f3f26;
  border-color: rgba(163, 78, 49, 0.7);
  background: rgba(163, 78, 49, 0.14);
}

.station-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(220px, 1fr));
  gap: 16px;
}
.station-grid.selecting .station-card {
  cursor: pointer;
}
.station-card.selected {
  border-color: rgba(169, 78, 49, 0.55);
  box-shadow: 0 0 0 1px rgba(169, 78, 49, 0.28);
}
.card-check {
  position: absolute;
  top: 10px;
  right: 10px;
  z-index: 3;
  width: 24px;
  height: 24px;
  border-radius: 7px;
  background: rgba(32, 24, 16, 0.62);
  border: 1px solid rgba(255, 247, 233, 0.5);
  display: grid;
  place-items: center;
  cursor: pointer;
  backdrop-filter: blur(4px);
}
.card-check input {
  width: 14px;
  height: 14px;
  margin: 0;
  accent-color: var(--rx-accent, #b35a35);
  cursor: pointer;
}
.card-fav-btn {
  position: absolute;
  right: 10px;
  bottom: 10px;
  z-index: 3;
  width: 34px;
  height: 34px;
  padding: 0;
  border-radius: 10px;
  border: 1px solid rgba(243, 235, 220, 0.22);
  background: rgba(58, 49, 40, 0.88);
  color: #f3ebdc;
  display: inline-grid;
  place-items: center;
  cursor: pointer;
  backdrop-filter: blur(6px);
  -webkit-backdrop-filter: blur(6px);
  transition: transform 0.12s ease, background 0.12s ease, color 0.12s ease, border-color 0.12s ease;
}
.card-fav-btn :deep(.favorite-icon) {
  display: block;
}
.card-fav-btn.on {
  color: #f3ebdc;
  border-color: rgba(243, 235, 220, 0.28);
  background: rgba(58, 49, 40, 0.92);
}
.card-fav-btn:hover {
  transform: scale(1.05);
  background: rgba(74, 63, 50, 0.95);
  border-color: rgba(243, 235, 220, 0.4);
}
.station-card {
  display: flex;
  flex-direction: column;
  min-width: 0;
  overflow: hidden;
  border-radius: 22px;
  border: 1px solid #dacbb7;
  background: var(--rx-panel);
  box-shadow: 0 12px 26px -24px rgba(60, 43, 28, 0.62);
  transition: transform 0.2s ease, border-color 0.2s ease, box-shadow 0.2s ease;
}
.station-card:hover {
  transform: translateY(-4px);
  border-color: #c4b095;
  box-shadow: 0 22px 35px -25px rgba(60, 43, 28, 0.6);
}
.station-card.playing { border-color: rgba(169, 78, 49, 0.5); }
.card-art {
  position: relative;
  height: 140px;
  overflow: hidden;
  color: #fff3df;
  padding: 14px;
}
.card-art-img {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  object-fit: cover;
  opacity: 0.85;
}
.card-art-overlay {
  position: relative;
  z-index: 1;
  display: flex;
  justify-content: space-between;
  gap: 8px;
}
.ch-badge,
.live-badge {
  border-radius: 999px;
  border: 1px solid rgba(255, 243, 223, 0.25);
  background: rgba(76, 44, 29, 0.2);
  padding: 4px 8px;
  font-size: 7px;
  font-weight: 600;
  letter-spacing: 0.14em;
  backdrop-filter: blur(4px);
}
.live-badge {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.live-badge.buf { background: rgba(196, 138, 46, 0.45); }
.card-art-title {
  position: absolute;
  left: 14px;
  bottom: 14px;
  z-index: 1;
  margin: 0;
  font-family: var(--rx-sans);
  font-size: 22px;
  font-weight: 700;
  line-height: 1;
  letter-spacing: 0.04em;
  max-width: calc(100% - 28px);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  text-shadow: 0 2px 8px rgba(0, 0, 0, 0.25);
}
.card-body {
  display: flex;
  flex-direction: column;
  flex: 1;
  gap: 0;
  padding: 12px 14px 14px;
}
.card-name {
  margin: 0;
  font-family: var(--rx-sans);
  font-size: 15px;
  line-height: 1.35;
  letter-spacing: 0.02em;
  color: #3b2f24;
  font-weight: 700;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.card-category {
  margin: 6px 0 0;
  font-size: 12px;
  line-height: 1.3;
  letter-spacing: 0.02em;
  color: #927b63;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.pulse-dot {
  width: 8px;
  height: 8px;
  margin-top: 6px;
  border-radius: 50%;
  background: #cbbba5;
  flex-shrink: 0;
}
.pulse-dot.on {
  background: var(--rx-accent);
  box-shadow: 0 0 0 3px rgba(179, 90, 53, 0.1);
}
.card-actions {
  margin-top: auto;
  padding-top: 12px;
  display: flex;
  align-items: center;
  gap: 8px;
}
.card-actions .btn-ghost,
.card-actions .btn-play {
  flex: 1;
  min-width: 0;
}
.icon-btn {
  box-sizing: border-box;
  width: 34px;
  height: 34px;
  padding: 0;
  margin: 0;
  border-radius: 10px;
  border: 1px solid #ded0bd;
  background: #f8f1e6;
  color: #846f58;
  cursor: pointer;
  display: inline-grid;
  place-items: center;
  line-height: 0;
  font-size: 0;
}
.icon-btn svg {
  display: block;
  flex-shrink: 0;
}
.icon-btn:hover { background: #efe2d1; border-color: #b8a489; }
.icon-btn.danger:hover { color: var(--rx-accent-deep); border-color: #c59a80; background: #f4e4d8; }

.empty-hint,
.empty-inline {
  padding: 28px 18px;
  text-align: center;
  color: var(--rx-muted);
  font-size: 13px;
}
.empty-hint.dashed {
  border: 1px dashed #cbb9a2;
  border-radius: 20px;
  background: rgba(245, 236, 223, 0.6);
}
.empty-title {
  margin: 0 0 8px;
  font-family: var(--rx-serif);
  font-size: 18px;
  color: #4c3c2e;
}
.empty-actions {
  margin-top: 16px;
  display: flex;
  justify-content: center;
  flex-wrap: wrap;
  gap: 10px;
}

/* Directory */
.dir-hero {
  position: relative;
  /* 允许搜索历史下拉溢出，否则会被裁切并与下方「热门/国内」叠在一起 */
  overflow: visible;
  border-radius: 32px;
  background: var(--rx-dark);
  color: #f2eadb;
  padding: 28px 32px;
  box-shadow: 0 30px 60px -38px rgba(37, 43, 33, 0.95);
  z-index: 8;
}
.dir-hero-rings {
  pointer-events: none;
  position: absolute;
  inset: 0;
  overflow: hidden;
  border-radius: inherit;
}
.dir-hero-rings::before {
  content: '';
  position: absolute;
  right: -100px;
  top: -120px;
  width: 360px;
  height: 360px;
  border-radius: 50%;
  border: 1px solid rgba(229, 216, 192, 0.1);
  box-shadow: 0 0 0 70px rgba(229, 216, 192, 0.05);
}
.dir-hero-grid { position: relative; z-index: 1; }
.dir-hero-lead {
  margin: 16px 0 0;
  max-width: 560px;
  font-size: 15px;
  line-height: 1.7;
  color: #d4c8b4;
}
.dir-search {
  margin-top: 22px;
  max-width: 560px;
  display: flex;
  align-items: center;
  gap: 8px;
  border-radius: 16px;
  border: 1px solid rgba(232, 221, 200, 0.2);
  background: #f8f1e5;
  padding: 6px;
  box-shadow: 0 15px 30px -24px rgba(0, 0, 0, 0.7);
  position: relative;
  z-index: 12;
}
.dir-search :deep(.search-input) {
  flex: 1;
  min-width: 0;
  /* 让历史面板相对整个搜索框定位，盖住下方筛选条 */
  position: static;
}
.dir-search :deep(.dir-search-input),
.dir-search :deep(.clearable-input) {
  width: 100%;
  background: transparent;
  border: 0;
  box-shadow: none;
}
.dir-search :deep(input) {
  flex: 1;
  min-width: 0;
  height: 42px;
  border: 0;
  background: transparent;
  padding: 0 12px;
  font-size: 15px;
  color: #44362a;
  outline: none;
}
.dir-search :deep(.search-history-panel) {
  left: 0;
  right: 0;
  top: calc(100% + 8px);
  z-index: 80;
  border-radius: 14px;
  border: 1px solid rgba(232, 221, 200, 0.22);
  background: #2a241c;
  box-shadow: 0 22px 48px -18px rgba(0, 0, 0, 0.78);
  color: #e8dcc8;
}
.dir-search :deep(.search-history-head),
.dir-search :deep(.search-history-title) {
  background: #2a241c;
  color: #c9b89f;
}
.dir-search :deep(.search-history-clear-all) {
  border-color: rgba(232, 221, 200, 0.22);
  background: rgba(58, 49, 40, 0.95);
  color: #e8dcc8;
}
.dir-search :deep(.search-history-pick) {
  background: rgba(74, 63, 50, 0.95);
  color: #f3ebdc;
}
.dir-search :deep(.search-history-pick:hover) {
  background: rgba(94, 78, 60, 0.98);
}
.dir-search :deep(.search-history-remove) {
  background: #1c1814;
  color: #e8dcc8;
  box-shadow: 0 0 0 1px rgba(232, 221, 200, 0.28);
}
.dir-search > button[type="submit"] {
  border: 0;
  border-radius: 12px;
  background: var(--rx-accent-deep);
  color: #fff7e9;
  padding: 10px 18px;
  font-size: 14px;
  font-weight: 600;
  letter-spacing: 0.04em;
  cursor: pointer;
  flex-shrink: 0;
}
.dir-search > button[type="submit"]:disabled { opacity: 0.6; cursor: not-allowed; }
.dir-meta {
  margin-top: 18px;
  display: flex;
  flex-wrap: wrap;
  gap: 18px;
  font-size: 13px;
  letter-spacing: 0.02em;
  color: #c9b89f;
}
.dir-meta span { display: inline-flex; align-items: center; gap: 8px; }
.dir-meta strong { font-weight: 700; color: #f0e2c8; }
.dir-source-hint {
  margin: 0 0 14px;
  font-size: 12.5px;
  line-height: 1.55;
  letter-spacing: 0.01em;
  color: #9a8b74;
}

.dir-section { margin-top: 22px; position: relative; z-index: 1; }
.dir-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  flex-wrap: wrap;
  margin-bottom: 18px;
}
.chip-row {
  display: inline-flex;
  flex-wrap: wrap;
  gap: 4px;
  padding: 4px;
  border-radius: 999px;
  border: 1px solid var(--rx-line);
  background: color-mix(in srgb, var(--rx-cream) 82%, transparent);
}
.filter-chip {
  border-radius: 999px;
  border: 0;
  background: transparent;
  color: var(--rx-muted);
  padding: 8px 18px;
  font-size: 12px;
  font-weight: 600;
  letter-spacing: 0.06em;
  cursor: pointer;
  transition: background 0.18s ease, color 0.18s ease, box-shadow 0.18s ease;
}
.filter-chip:hover:not(:disabled) {
  background: color-mix(in srgb, var(--rx-cream-deep) 80%, transparent);
  color: var(--rx-ink);
}
.filter-chip.active {
  background: var(--rx-wood);
  color: #f8f0e3;
  box-shadow: 0 4px 12px rgba(62, 52, 41, 0.24);
}
.filter-chip:disabled { opacity: 0.55; cursor: default; }

html[data-theme="dark"] .chip-row {
  border-color: rgba(216, 201, 180, 0.16);
  background: rgba(22, 18, 14, 0.72);
}
html[data-theme="dark"] .filter-chip {
  color: rgba(201, 191, 173, 0.55);
}
html[data-theme="dark"] .filter-chip:hover:not(:disabled) {
  background: rgba(74, 63, 50, 0.55);
  color: #f3ebdc;
}
html[data-theme="dark"] .filter-chip.active {
  background: linear-gradient(180deg, #c46742 0%, #a94e31 100%);
  color: #fff7e9;
  box-shadow:
    0 4px 14px -4px rgba(169, 78, 49, 0.72),
    inset 0 1px 0 rgba(255, 255, 255, 0.22);
}
html[data-theme="dark"] .filter-chip.active:hover:not(:disabled) {
  background: linear-gradient(180deg, #c96f4c 0%, #b35a35 100%);
  color: #fff7e9;
}
.dir-toolbar-right {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-left: auto;
  flex-wrap: wrap;
}
.filter-chip.refresh {
  border: 1px solid var(--rx-line);
  background: color-mix(in srgb, var(--rx-cream-deep) 70%, transparent);
  color: var(--rx-ink);
}
.filter-chip.refresh:hover:not(:disabled) {
  border-color: color-mix(in srgb, var(--rx-accent) 45%, var(--rx-line));
  color: var(--rx-accent-deep);
}
html[data-theme="dark"] .filter-chip.refresh {
  border-color: rgba(216, 201, 180, 0.22);
  background: rgba(58, 49, 40, 0.75);
  color: #e8dcc8;
}
html[data-theme="dark"] .filter-chip.refresh:hover:not(:disabled) {
  background: rgba(74, 63, 50, 0.9);
  color: #fff7e9;
}
.result-count {
  margin: 0;
  font-size: 13px;
  letter-spacing: 0.02em;
  color: var(--rx-muted);
}
.result-count strong {
  font-family: var(--rx-mono);
  color: var(--rx-ink);
}
.dir-footer-cta {
  margin-top: 22px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 20px;
  flex-wrap: wrap;
}

.rx-footer {
  margin-top: 36px;
  padding: 22px 0;
  border-top: 1px solid var(--rx-line);
  display: flex;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  font-size: 13px;
  letter-spacing: 0.02em;
  color: var(--rx-muted);
}
.rx-footer p { margin: 0; }

/* —— Dock（与全局 PlayerBar 同策略：fixed + 避让侧栏/手机底栏） —— */
.rx-dock {
  position: fixed;
  left: var(--sidebar-width, 0px);
  right: 0;
  bottom: 0;
  z-index: 115;
  padding: 0 12px calc(10px + env(safe-area-inset-bottom, 0px));
  pointer-events: none;
  transition: left 0.22s ease;
  box-sizing: border-box;
}
.dock-inner {
  pointer-events: auto;
  max-width: 1440px;
  margin: 0 auto;
  display: flex;
  align-items: center;
  gap: 12px;
  border-radius: 20px;
  border: 1px solid #cbbca6;
  background: rgba(248, 242, 231, 0.95);
  padding: 12px 14px;
  box-shadow: 0 18px 50px -20px rgba(50, 37, 25, 0.58), inset 0 1px 0 #fff;
  backdrop-filter: blur(16px);
  -webkit-backdrop-filter: blur(16px);
}
.dock-left {
  display: flex;
  align-items: center;
  gap: 12px;
  min-width: 0;
  flex: 1;
}
.dock-cover {
  width: 40px;
  height: 40px;
  border-radius: 12px;
  overflow: hidden;
  flex-shrink: 0;
  display: grid;
  place-items: center;
  color: #705b45;
  border: 1px solid #c9b89f;
  background: linear-gradient(145deg, #f8f0e3, #e6d7c0);
  box-shadow: inset 0 1px 0 #fff;
}
.dock-cover img { width: 100%; height: 100%; object-fit: cover; }
.dock-copy { min-width: 0; }
.dock-status {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 8px;
  font-weight: 600;
  letter-spacing: 0.16em;
  text-transform: uppercase;
  color: #8f7358;
}
.dock-live-tag {
  border-radius: 999px;
  border: 1px solid #d3c1ac;
  padding: 2px 6px;
  font-size: 7px;
  letter-spacing: 0.1em;
  color: #9a7e61;
}
.dock-live-tag.buf { color: #c48a2e; border-color: rgba(196, 138, 46, 0.4); }
.dock-name {
  margin: 4px 0 0;
  font-size: 11px;
  font-weight: 500;
  letter-spacing: 0.03em;
  color: #3e3227;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.dock-meta {
  margin-left: 8px;
  font-size: 9px;
  font-weight: 400;
  color: #8a755e;
}
.dock-controls {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
}
.dock-btn {
  width: 36px;
  height: 36px;
  padding: 0;
  border-radius: 50%;
  border: 1px solid #d3c3ad;
  background: #f5ede0;
  color: #7c6751;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  line-height: 0;
  cursor: pointer;
}
.dock-btn svg {
  display: block;
  flex-shrink: 0;
}
.dock-btn .icon-play {
  transform: translateX(1px);
}
.dock-btn:hover:not(:disabled) { background: #eee2d1; border-color: #baa68b; }
.dock-btn:disabled { opacity: 0.4; cursor: not-allowed; }
.dock-btn.play {
  width: 44px;
  height: 44px;
  border-color: #9e4328;
  background: linear-gradient(180deg, #c96b46, #a74a2d);
  color: #fff7e9;
  box-shadow: 0 5px 12px -5px rgba(137, 57, 33, 0.8), inset 0 1px 0 rgba(255, 255, 255, 0.25);
}
.dock-btn.play:hover { transform: translateY(-1px); }
.phys-key .icon-play {
  transform: translateX(1px);
}
.phys-key > svg {
  display: block;
  flex-shrink: 0;
}
.dock-right {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 16px;
  min-width: 0;
  flex: 1;
}
.dock-signal {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 7px;
  letter-spacing: 0.12em;
  text-transform: uppercase;
  color: #9a846d;
}
.dock-onair {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  border-left: 1px solid #d6c7b3;
  padding-left: 16px;
  font-size: 7px;
  font-weight: 600;
  letter-spacing: 0.16em;
  text-transform: uppercase;
  color: #8f7b64;
}
.dock-onair.on { color: #a34e31; }
.dock-onair .dot { background: #a9977f; }
.dock-onair.on .dot { background: var(--rx-accent); }

/* —— Modals —— */
.edit-mask {
  position: fixed;
  inset: 0;
  z-index: 1900;
  display: grid;
  place-items: center;
  padding: 16px;
  background: rgba(32, 24, 16, 0.62);
  backdrop-filter: blur(8px);
  -webkit-backdrop-filter: blur(8px);
}
.edit-sheet {
  width: min(450px, 100%);
  max-height: min(88vh, 640px);
  display: flex;
  flex-direction: column;
  border-radius: 28px;
  border: 1px solid #d5c5b0;
  background: #fbf6ed;
  color: #3a2f25;
  box-shadow: 0 35px 80px -25px rgba(40, 29, 19, 0.7);
  overflow: hidden;
  isolation: isolate;
}
html[data-theme="dark"] .edit-sheet {
  border-color: rgba(216, 201, 180, 0.22);
  background: #2f281f;
  color: var(--rx-ink);
  box-shadow: 0 35px 80px -25px rgba(0, 0, 0, 0.78);
}
html[data-theme="dark"] .edit-head h3 { color: var(--rx-ink); }
html[data-theme="dark"] .edit-lead { color: var(--rx-muted); }
html[data-theme="dark"] .edit-label { color: var(--rx-muted); }
html[data-theme="dark"] .edit-input {
  border-color: var(--rx-line);
  background: #3a3128;
  color: var(--rx-ink);
}
html[data-theme="dark"] .edit-input:focus {
  border-color: rgba(196, 176, 146, 0.45);
  box-shadow: 0 0 0 2px rgba(179, 90, 53, 0.2);
}
html[data-theme="dark"] .edit-foot { border-top-color: var(--rx-line); }
.edit-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
  padding: 22px 22px 0;
}
.edit-head h3 {
  margin: 8px 0 0;
  font-family: var(--rx-serif);
  font-size: 25px;
  letter-spacing: 0.02em;
  font-weight: 500;
  color: #3a2f25;
}
.edit-lead {
  margin: 8px 0 0;
  font-size: 10px;
  line-height: 1.7;
  color: #8a745d;
}
.edit-body {
  flex: 1;
  min-height: 0;
  overflow: auto;
  display: flex;
  flex-direction: column;
  gap: 14px;
  padding: 18px 22px;
}
.edit-cover-block { display: flex; flex-direction: column; gap: 6px; }
.edit-cover-row { display: flex; gap: 12px; align-items: center; }
.edit-cover-actions {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 6px;
}
.edit-cover-actions .edit-input { width: 100%; }
.edit-label {
  display: block;
  font-size: 9px;
  font-weight: 500;
  letter-spacing: 0.06em;
  color: #735e48;
}
.edit-field { display: flex; flex-direction: column; gap: 6px; }
.edit-input {
  width: 100%;
  height: 40px;
  box-sizing: border-box;
  border-radius: 12px;
  border: 1px solid #d2c2ad;
  background: #fbf6ed;
  color: #44362a;
  padding: 0 12px;
  font-size: 12px;
  outline: none;
}
.edit-input:focus {
  border-color: #b39b7e;
  box-shadow: 0 0 0 2px rgba(201, 182, 153, 0.2);
}
.edit-foot {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  padding: 14px 22px 20px;
  border-top: 1px solid #e2d6c6;
}
.edit-foot-spacer { flex: 1; }
.cover-picker {
  width: 64px;
  height: 64px;
  border-radius: 12px;
  border: 1px dashed #d2c2ad;
  background: #f3e9da;
  display: grid;
  place-items: center;
  cursor: pointer;
  overflow: hidden;
  flex-shrink: 0;
}
.cover-picker:hover { border-color: var(--rx-accent); }
.cover-preview { width: 100%; height: 100%; object-fit: cover; display: block; }
.cover-placeholder { font-size: 11px; color: #9b8570; }
.cover-clear {
  border: 0;
  background: transparent;
  color: #9b8570;
  font-size: 11px;
  cursor: pointer;
  padding: 0;
}
.cover-clear:hover { color: var(--rx-accent-deep); }
.form-error {
  margin: 0;
  color: #a94e31;
  font-size: 12px;
}

@keyframes blink-live {
  50% { opacity: 0.35; }
}
@keyframes blink-buf {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.4; }
}
@keyframes phys-spin {
  to { transform: rotate(360deg); }
}
@keyframes phys-buf-pulse {
  0%, 100% { filter: brightness(0.95); }
  50% { filter: brightness(1.12); }
}

/* —— Responsive —— */
@media (max-width: 1100px) {
  .receiver-grid,
  .home-lower,
  .mine-layout {
    grid-template-columns: 1fr;
  }
  .device-body { grid-template-columns: 1fr; }
  .speaker,
  .speaker-frame,
  .speaker-mesh { min-height: 108px; }
  .dock-meta { display: none; }
}

@media (max-width: 768px) {
  .radio-page {
    --rx-dock-h: 78px;
    /* 顶栏由 App 预留；底栏为播放坞 + 手机 Tab */
    height: auto;
    min-height: 100%;
    max-height: none;
    padding-bottom: calc(var(--rx-dock-h) + var(--mobile-nav-height, 56px) + env(safe-area-inset-bottom, 0px) + 12px);
  }
  .radio-page.is-page-fullscreen,
  .radio-page:fullscreen,
  .radio-page:-webkit-full-screen {
    height: 100dvh;
    max-height: 100dvh;
    padding-bottom: 0;
  }
  .radio-page.is-page-fullscreen .rx-main,
  .radio-page:fullscreen .rx-main,
  .radio-page:-webkit-full-screen .rx-main {
    padding: 10px 12px 8px;
  }
  .radio-page.is-page-fullscreen .rx-dock,
  .radio-page:fullscreen .rx-dock,
  .radio-page:-webkit-full-screen .rx-dock {
    bottom: auto;
    padding: 0 12px calc(10px + env(safe-area-inset-bottom, 0px));
  }
  .clock-block,
  .brand-en,
  .hero .eyebrow,
  .hero-lead { display: none; }
  .rx-dock {
    left: 0;
    right: 0;
    /* 用全局 token，避免依赖仅在 .radio-page 上的 --rx-mobile-nav */
    bottom: calc(var(--mobile-nav-height, 56px) + env(safe-area-inset-bottom, 0px));
    padding: 0 10px 8px;
    z-index: 115;
  }
  .desktop-only { display: none !important; }
  .rx-header {
    position: sticky;
    top: 0;
    z-index: 30;
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto;
    align-items: center;
    padding: 8px 12px 6px;
    gap: 8px;
    background: color-mix(in srgb, var(--rx-bg) 92%, transparent);
    backdrop-filter: blur(12px);
  }
  .rx-header.is-fs-compact {
    display: flex;
    justify-content: center;
    padding: calc(8px + env(safe-area-inset-top, 0px)) 56px 6px 12px;
    background: color-mix(in srgb, var(--rx-bg) 92%, transparent);
  }
  .rx-header.is-fs-compact .pill-nav {
    order: 0;
    grid-column: auto;
    width: 100%;
    max-width: 420px;
  }
  .header-meta { margin-left: 0; }
  .brand { min-width: 0; }
  .brand-mark { width: 36px; height: 36px; border-radius: 12px; }
  .brand-cn {
    font-size: 16px;
    letter-spacing: 0.06em;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .pill-nav {
    order: 3;
    grid-column: 1 / -1;
    width: 100%;
    justify-content: stretch;
    padding: 4px;
  }
  .pill {
    flex: 1;
    text-align: center;
    min-height: 40px;
    padding: 8px 4px;
    font-size: 14px;
    letter-spacing: 0;
  }
  .back-chip { height: 36px; padding: 0 12px; font-size: 13px; }
  .fs-chip {
    width: 36px;
    height: 36px;
  }
  .fs-actions { gap: 4px; }
  .rx-main { padding: 0 12px 16px; }
  .hero { padding: 6px 0 12px; gap: 12px; }
  .hero-title, .tab-title { margin-top: 0; font-size: 26px; }
  .hero-stats {
    width: 100%;
    gap: 18px;
    border: 0;
    padding: 0;
  }
  .stat-num { font-size: 22px; }
  .stat-label { font-size: 12px; letter-spacing: 0.02em; }
  .speaker,
  .speaker-frame,
  .speaker-mesh { min-height: 72px; }
  .stay-chip {
    max-width: calc(100% - 12px);
    font-size: 11px;
    letter-spacing: 0;
    padding: 4px 10px;
  }
  .lcd { padding: 10px 12px; }
  .lcd-title { font-size: 16px; }
  .phys-slider { height: 18px; }
  .phys-slider::-webkit-slider-thumb { width: 28px; height: 40px; }
  .phys-slider::-moz-range-thumb { width: 28px; height: 40px; }
  .phys-keys { grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 6px; }
  .phys-key { height: 48px; border-radius: 12px; }
  .device-chassis { border-radius: 22px; padding: 6px; }
  .device-face { border-radius: 18px; padding: 12px; }
  .device-foot { display: none; }
  .device-bottom { display: none; }
  .info-panel { padding: 14px; border-radius: 20px; }
  .info-avatar { width: 56px; height: 56px; border-radius: 16px; }
  .info-divider { flex-wrap: wrap; }
  .preview-scroll { max-height: min(320px, 42vh); }
  .preview-list { grid-template-columns: 1fr; }
  .dir-hero { padding: 18px 14px; border-radius: 20px; }
  .dir-hero-lead { font-size: 14px; }
  .dir-search { max-width: none; }
  .dir-cta { padding: 16px; border-radius: 20px; }
  .dir-cta h2 { font-size: 22px; }
  .dir-cta-tags span { font-size: 12px; }
  .tab-actions { width: 100%; }
  .tab-actions .btn-ghost,
  .tab-actions .btn-accent { flex: 1; min-height: 40px; }
  .mine-side { display: none; }
  .mine-layout { display: block; }
  .station-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; }
  .card-art { height: 112px; }
  .card-body { padding: 10px 10px 12px; }
  .card-name { font-size: 13px; }
  .card-category { margin-top: 4px; font-size: 11px; }
  .station-card .tag-row.one-line { margin-top: 6px; }
  .card-actions { gap: 6px; padding-top: 8px; }
  .card-actions .btn-ghost.sm,
  .card-actions .btn-play { padding: 8px 6px; font-size: 12px; }
  .panel-toolbar-actions {
    width: 100%;
    justify-content: stretch;
  }
  .panel-toolbar-actions .btn-ghost.sm {
    flex: 1;
    min-height: 40px;
  }
  .rx-footer {
    flex-direction: column;
    align-items: flex-start;
    gap: 6px;
    margin-top: 20px;
    padding: 16px 0;
    font-size: 12px;
  }
  .dock-inner { gap: 8px; padding: 8px 10px; border-radius: 16px; }
  .dock-cover { width: 36px; height: 36px; }
  .dock-status { font-size: 11px; letter-spacing: 0.02em; text-transform: none; }
  .dock-name { font-size: 13px; margin-top: 2px; }
  .dock-btn { width: 40px; height: 40px; }
  .dock-btn.play { width: 46px; height: 46px; }
  .edit-mask { align-items: flex-end; padding: 0; }
  .edit-sheet {
    width: 100%;
    max-height: min(92dvh, 760px);
    border-radius: 20px 20px 0 0;
  }
}

@media (min-width: 769px) {
  .rx-header,
  .rx-main { padding-left: 40px; padding-right: 40px; }
  .rx-dock { padding-left: 24px; padding-right: 24px; }
}

/* —— 暗黑：取消灰白奶油底，改深木色面 —— */
html[data-theme="dark"] .device-chassis {
  border-color: rgba(216, 201, 180, 0.18);
  background: linear-gradient(150deg, #3a3128 0%, #2c251e 56%, #221c17 100%);
  box-shadow:
    0 44px 70px -38px rgba(8, 5, 3, 0.9),
    0 12px 24px -18px rgba(8, 5, 3, 0.55);
}
html[data-theme="dark"] .device-face {
  border-color: rgba(197, 176, 146, 0.28);
  background: linear-gradient(140deg, #342c24, #2a231c 58%, #241e18);
  box-shadow:
    inset 0 2px 2px rgba(255, 255, 255, 0.06),
    inset 0 -5px 18px rgba(0, 0, 0, 0.35);
}
html[data-theme="dark"] .device-grain {
  opacity: 0.12;
  background: repeating-linear-gradient(
    112deg,
    rgba(255, 255, 255, 0.06) 0,
    rgba(255, 255, 255, 0.06) 1px,
    transparent 1px,
    transparent 7px
  );
}
html[data-theme="dark"] .mini-knob {
  color: #c9bfad;
  border-color: rgba(185, 164, 135, 0.45);
  background: #3e3429;
  box-shadow: inset 0 1px 1px rgba(255, 255, 255, 0.08), 0 2px 4px rgba(0, 0, 0, 0.35);
}
html[data-theme="dark"] .device-brand-en { color: #9a846c; }
html[data-theme="dark"] .device-model { color: #c9bfad; }
html[data-theme="dark"] .on-air-tag { color: #9a846c; }
html[data-theme="dark"] .on-air-tag .dot { background: #7a6a55; }
html[data-theme="dark"] .speaker-frame {
  border-color: rgba(177, 150, 116, 0.4);
  background: linear-gradient(135deg, #4a3f32, #3a3128);
  box-shadow: inset 0 2px 2px rgba(255, 255, 255, 0.08), 0 16px 28px -16px rgba(0, 0, 0, 0.7);
}
html[data-theme="dark"] .stay-chip {
  border-color: rgba(204, 187, 164, 0.28);
  background: #3e3429;
  color: #c9bfad;
  box-shadow: 0 3px 7px rgba(0, 0, 0, 0.35);
}
html[data-theme="dark"] .slider-head { color: #9a846c; }
html[data-theme="dark"] .slider-val { color: #f3ebdc; }
html[data-theme="dark"] .slider-ticks i { background: rgba(154, 132, 108, 0.45); }
html[data-theme="dark"] .phys-slider {
  border-color: rgba(185, 161, 129, 0.4);
  background: #2a231c;
  box-shadow: inset 0 2px 4px rgba(0, 0, 0, 0.45), 0 1px 0 rgba(255, 255, 255, 0.06);
}
html[data-theme="dark"] .phys-slider::-webkit-slider-thumb {
  border-color: rgba(172, 146, 112, 0.55);
  background: linear-gradient(180deg, #5a4c3c, #3e3429);
  box-shadow: 0 2px 5px rgba(0, 0, 0, 0.45), inset 0 1px 0 rgba(255, 255, 255, 0.12);
}
html[data-theme="dark"] .phys-slider::-moz-range-thumb {
  border-color: rgba(172, 146, 112, 0.55);
  background: linear-gradient(180deg, #5a4c3c, #3e3429);
  box-shadow: 0 2px 5px rgba(0, 0, 0, 0.45);
}
html[data-theme="dark"] .phys-key {
  color: #e8dcc8;
  border-color: rgba(196, 176, 146, 0.35);
  background: linear-gradient(180deg, #4a3f32, #352c22);
  box-shadow:
    0 4px 0 #241e18,
    0 7px 12px -7px rgba(0, 0, 0, 0.55),
    inset 0 1px 0 rgba(255, 255, 255, 0.1);
}
html[data-theme="dark"] .phys-key:active:not(:disabled) {
  box-shadow: 0 2px 0 #241e18, inset 0 1px 2px rgba(0, 0, 0, 0.35);
}
html[data-theme="dark"] .device-bottom {
  border-top-color: rgba(211, 195, 173, 0.22);
  color: #9a846c;
}

html[data-theme="dark"] .info-panel {
  border-color: rgba(216, 201, 180, 0.18);
  background: linear-gradient(150deg, #3a3128 0%, #2c251e 100%);
  box-shadow:
    0 44px 70px -38px rgba(8, 5, 3, 0.9),
    0 12px 24px -18px rgba(8, 5, 3, 0.55),
    inset 0 1px 0 rgba(255, 255, 255, 0.06);
}
html[data-theme="dark"] .info-live { color: #9a846c; }
html[data-theme="dark"] .info-copy h2 { color: var(--rx-ink); }
html[data-theme="dark"] .info-meta { color: var(--rx-muted); }
html[data-theme="dark"] .info-divider {
  border-top-color: var(--rx-line);
  border-bottom-color: var(--rx-line);
}
html[data-theme="dark"] .info-divider p { color: var(--rx-ink); }
html[data-theme="dark"] .info-fav-btn {
  border-color: var(--rx-line);
  background: var(--rx-cream-deep);
  color: var(--rx-muted);
}
html[data-theme="dark"] .info-fav-btn:hover:not(:disabled) {
  background: var(--bg-hover);
  border-color: var(--rx-line);
  color: var(--rx-accent-hot);
}
html[data-theme="dark"] .info-fav-btn.on {
  border-color: rgba(179, 90, 53, 0.5);
  background: color-mix(in srgb, var(--rx-accent) 22%, var(--rx-cream-deep));
  color: var(--rx-accent-hot);
}
html[data-theme="dark"] .status-chip {
  border-color: var(--rx-line);
  background: var(--rx-cream-deep);
  color: var(--rx-muted);
}
html[data-theme="dark"] .info-cell { border-bottom-color: var(--rx-line-soft); }
html[data-theme="dark"] .info-cell .k { color: var(--rx-muted-soft); }
html[data-theme="dark"] .info-cell .v { color: var(--rx-ink); }
html[data-theme="dark"] .tag-chip {
  border: 0;
  background: rgba(216, 201, 180, 0.12);
  color: #c9b89f;
}
html[data-theme="dark"] .signal-card {
  border-color: var(--rx-line);
  background: color-mix(in srgb, var(--rx-cream-deep) 88%, transparent);
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.05);
}
html[data-theme="dark"] .signal-card-head,
html[data-theme="dark"] .signal-card-foot { color: var(--rx-muted-soft); }
html[data-theme="dark"] .signal-card-head p { color: var(--rx-muted); }
html[data-theme="dark"] .signal-card-foot { border-top-color: var(--rx-line-soft); }

html[data-theme="dark"] .mine-preview,
html[data-theme="dark"] .panel,
html[data-theme="dark"] .side-card,
html[data-theme="dark"] .dir-footer-cta {
  background: color-mix(in srgb, var(--rx-panel) 90%, transparent);
  box-shadow: 0 18px 40px -30px rgba(0, 0, 0, 0.7);
}
html[data-theme="dark"] .ghost-link {
  border-color: var(--rx-line);
  background: var(--rx-cream-deep);
  color: var(--rx-muted);
}
html[data-theme="dark"] .ghost-link:hover {
  background: var(--bg-hover);
  border-color: var(--rx-line);
}

html[data-theme="dark"] .dock-inner {
  border-color: var(--rx-line);
  background: color-mix(in srgb, var(--bg-player) 96%, transparent);
  box-shadow: 0 18px 50px -20px rgba(0, 0, 0, 0.65), inset 0 1px 0 rgba(255, 255, 255, 0.06);
}
html[data-theme="dark"] .dock-cover {
  color: var(--rx-muted);
  border-color: var(--rx-line);
  background: linear-gradient(145deg, #4a3f32, #3e3429);
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.08);
}
html[data-theme="dark"] .dock-status { color: var(--rx-muted-soft); }
html[data-theme="dark"] .dock-live-tag {
  border-color: var(--rx-line);
  color: var(--rx-muted);
}
html[data-theme="dark"] .dock-name { color: var(--rx-ink); }
html[data-theme="dark"] .dock-meta { color: var(--rx-muted); }
html[data-theme="dark"] .dock-btn {
  color: var(--rx-muted);
  border-color: var(--rx-line);
  background: var(--rx-cream-deep);
}
html[data-theme="dark"] .dock-btn:hover:not(:disabled) {
  background: var(--bg-hover);
  border-color: var(--rx-line);
}
/* 暗色通用 .dock-btn 特异性更高，需单独保住播放键琥珀填充 */
html[data-theme="dark"] .dock-btn.play {
  border-color: #9e4328;
  background: linear-gradient(180deg, #c96b46, #a74a2d);
  color: #fff7e9;
  box-shadow: 0 5px 12px -5px rgba(137, 57, 33, 0.8), inset 0 1px 0 rgba(255, 255, 255, 0.25);
}
html[data-theme="dark"] .dock-btn.play:hover:not(:disabled) {
  background: linear-gradient(180deg, #d07450, #b35333);
  border-color: #9e4328;
  transform: translateY(-1px);
}
html[data-theme="dark"] .dock-signal { color: var(--rx-muted-soft); }
html[data-theme="dark"] .dock-signal .signal-bars.sm i {
  background: rgba(179, 90, 53, 0.75);
}
html[data-theme="dark"] .dock-onair {
  border-left-color: var(--rx-line);
  color: var(--rx-muted);
}
html[data-theme="dark"] .dock-onair.on { color: var(--rx-accent-hot); }
html[data-theme="dark"] .dock-onair.on .dot { background: var(--rx-accent); }
html[data-theme="dark"] .dock-status .dot.on { background: var(--rx-accent); }

/* 暗黑：电台卡片正文 / 标签 / 按钮对比度 */
html[data-theme="dark"] .station-card {
  border-color: rgba(216, 201, 180, 0.18);
  background: color-mix(in srgb, var(--rx-panel) 92%, #1a1510);
  box-shadow: 0 14px 28px -22px rgba(0, 0, 0, 0.75);
}
html[data-theme="dark"] .station-card:hover {
  border-color: rgba(216, 201, 180, 0.32);
}
html[data-theme="dark"] .card-name {
  color: #f3ebdc;
}
html[data-theme="dark"] .card-category {
  color: #c9b89f;
}
html[data-theme="dark"] .pulse-dot {
  background: #7a6a55;
}
html[data-theme="dark"] .tag-chip {
  border: 0;
  background: rgba(216, 201, 180, 0.12);
  color: #c9b89f;
}
html[data-theme="dark"] .tag-chip.muted {
  background: transparent;
}
html[data-theme="dark"] .info-panel .tag-chip,
html[data-theme="dark"] .signal-card .tag-chip {
  border: 1px solid rgba(216, 201, 180, 0.28);
  background: rgba(58, 49, 40, 0.9);
  color: #d8c9b4;
}
html[data-theme="dark"] .info-panel .tag-chip.muted,
html[data-theme="dark"] .signal-card .tag-chip.muted {
  border-style: dashed;
  background: rgba(58, 49, 40, 0.9);
}
html[data-theme="dark"] .btn-ghost,
html[data-theme="dark"] .btn-ghost.sm {
  border-color: rgba(216, 201, 180, 0.32);
  background: rgba(58, 49, 40, 0.92);
  color: #e8dcc8;
}
html[data-theme="dark"] .btn-ghost:hover,
html[data-theme="dark"] .btn-ghost.sm:hover {
  background: rgba(74, 63, 50, 0.98);
  border-color: rgba(216, 201, 180, 0.48);
}
html[data-theme="dark"] .btn-ghost.sm.is-saved {
  border-color: rgba(232, 220, 200, 0.55);
  background: rgba(32, 27, 22, 0.95);
  color: #f4ebe0;
}
html[data-theme="dark"] .btn-ghost.sm.is-saved:hover:not(:disabled) {
  border-color: rgba(179, 90, 53, 0.7);
  background: rgba(179, 90, 53, 0.18);
  color: #f0a58a;
}
html[data-theme="dark"] .btn-ghost.sm.danger {
  color: #e08a6a;
  border-color: rgba(179, 90, 53, 0.55);
  background: rgba(179, 90, 53, 0.14);
}
html[data-theme="dark"] .btn-ghost.sm.danger:hover:not(:disabled) {
  color: #f0a58a;
  border-color: rgba(179, 90, 53, 0.75);
  background: rgba(179, 90, 53, 0.22);
}
html[data-theme="dark"] .station-card.selected {
  border-color: rgba(179, 90, 53, 0.65);
  box-shadow: 0 0 0 1px rgba(179, 90, 53, 0.35);
}
html[data-theme="dark"] .card-check {
  background: rgba(12, 8, 4, 0.72);
  border-color: rgba(243, 235, 220, 0.35);
}
html[data-theme="dark"] .card-fav-btn {
  background: rgba(58, 49, 40, 0.92);
  border-color: rgba(243, 235, 220, 0.22);
  color: #f3ebdc;
}
html[data-theme="dark"] .card-fav-btn.on {
  color: #f3ebdc;
  border-color: rgba(243, 235, 220, 0.28);
}
html[data-theme="dark"] .btn-play {
  color: #fff7e9;
}
html[data-theme="dark"] .icon-btn {
  border-color: rgba(216, 201, 180, 0.28);
  background: rgba(58, 49, 40, 0.92);
  color: #d4c4ae;
}
html[data-theme="dark"] .icon-btn:hover {
  background: rgba(74, 63, 50, 0.98);
  border-color: rgba(216, 201, 180, 0.45);
}
html[data-theme="dark"] .panel-toolbar {
  border-bottom-color: var(--rx-line-soft);
}
html[data-theme="dark"] .side-count .big { color: #f3ebdc; }
html[data-theme="dark"] .side-count-label { color: #c9b89f; }
html[data-theme="dark"] .side-count-hint { color: #d08a6a; }
html[data-theme="dark"] .empty-title { color: #f3ebdc; }
html[data-theme="dark"] .empty-hint.dashed {
  border-color: rgba(216, 201, 180, 0.28);
  background: rgba(42, 34, 26, 0.55);
}
html[data-theme="dark"] .dir-meta { color: #c9b89f; }
html[data-theme="dark"] .dir-source-hint { color: #8f816d; }
html[data-theme="dark"] .preview-meta { color: #c9b89f; }
</style>
