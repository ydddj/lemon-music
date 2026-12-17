<template>
  <div class="search-page">
    <div class="page-title">搜索</div>
    <div class="page-subtitle">搜索歌曲、专辑、歌手或歌单，试听、下载；大批量下载按批次与间隔入队，可查看剩余、立即继续或取消</div>

    <div v-if="playlistPickTarget" class="pick-hint card">
      点击歌曲右侧「加入歌单」，或勾选后点「加入歌单」，添加到「{{ playlistPickTarget.name }}」
    </div>

    <div class="search-header card">
      <form class="search-row" @submit.prevent="doSearch">
        <SearchInput
          ref="searchInputRef"
          v-model="searchState.keyword"
          :history-key="SEARCH_HISTORY_KEYS.online"
          :history-merge-prefix="`${SEARCH_HISTORY_KEYS.online}:`"
          history-show-all
          :max-history="20"
          variant="bar"
          show-search-icon
          input-wrap-class="search-bar"
          :placeholder="searchPlaceholder"
          enterkeyhint="search"
          @select="doSearch"
        />
        <button type="submit" class="btn-primary search-btn" :disabled="isSearching">
          {{ isSearching ? '搜索中...' : '搜索' }}
        </button>
      </form>
      <div class="mode-tabs">
        <button
          :class="['mode-tab', { active: searchState.searchMode === 'song' }]"
          @click="switchSearchMode('song')"
        >歌曲</button>
        <button
          :class="['mode-tab', { active: searchState.searchMode === 'album' }]"
          @click="switchSearchMode('album')"
        >专辑</button>
        <button
          :class="['mode-tab', { active: searchState.searchMode === 'artist' }]"
          @click="switchSearchMode('artist')"
        >歌手</button>
        <button
          :class="['mode-tab', { active: searchState.searchMode === 'playlist' }]"
          @click="switchSearchMode('playlist')"
        >歌单</button>
      </div>
      <div class="source-tabs">
        <button
          v-for="(info, key) in searchState.sources" :key="key"
          :class="['tab', { active: searchState.activeSource === key }]"
          @click="switchSource(key)"
        >{{ platformLabel(key, info) }}</button>
      </div>
    </div>

    <div v-if="searchState.viewMode === 'album-detail' && searchState.albumInfo" class="album-detail-toolbar">
      <button class="btn-ghost btn-sm" @click="backToAlbumList">
        {{ searchState.detailKind === 'book' ? '← 返回书单' : '← 返回专辑列表' }}
      </button>
    </div>

    <div v-if="searchState.viewMode === 'artist-detail' && searchState.artistInfo" class="album-detail-toolbar">
      <button class="btn-ghost btn-sm" @click="backToArtistList">← 返回歌手列表</button>
    </div>

    <div v-if="searchState.viewMode === 'playlist-detail' && searchState.playlistInfo" class="album-detail-toolbar">
      <button class="btn-ghost btn-sm" @click="backToPlaylistList">← 返回歌单列表</button>
    </div>

    <div v-if="searchState.viewMode === 'album-detail' && searchState.albumInfo" class="album-info card">
      <div class="album-cover-wrap">
        <CoverArt :src="searchState.albumInfo.img" />
      </div>
      <div class="album-meta">
        <h2 class="album-name">
          {{ cleanText(searchState.albumInfo.name) || (searchState.detailKind === 'book' ? '未命名书籍' : '未命名专辑') }}
        </h2>
        <div class="album-tags">
          <span v-if="searchState.albumInfo.author">
            {{ searchState.detailKind === 'book' ? '作者' : '歌手' }}：{{ cleanText(searchState.albumInfo.author) }}
          </span>
          <span v-if="searchState.albumInfo.publishTime && searchState.detailKind !== 'book'">
            发行：{{ searchState.albumInfo.publishTime }}
          </span>
          <span>
            共 {{ searchState.results.length }}
            {{ searchState.detailKind === 'book' ? '章' : '首' }}
          </span>
        </div>
        <p v-if="searchState.albumInfo.desc" class="album-desc">{{ cleanText(searchState.albumInfo.desc) }}</p>
        <div v-if="searchState.detailKind !== 'book'" class="album-actions">
          <button
            class="btn-ghost btn-sm"
            type="button"
            :class="{ 'fav-active': albumFavorited }"
            @click="onToggleAlbumFavorite"
          >
            {{ albumFavorited ? '已收藏专辑' : '收藏专辑' }}
          </button>
        </div>
      </div>
    </div>

    <div v-if="searchState.viewMode === 'artist-detail' && searchState.artistInfo" class="album-info card">
      <div class="album-cover-wrap artist-avatar-wrap">
        <CoverArt :src="searchState.artistInfo.img" />
      </div>
      <div class="album-meta">
        <h2 class="album-name">{{ cleanText(searchState.artistInfo.name) || '未命名歌手' }}</h2>
        <div class="album-tags">
          <span v-if="searchState.artistInfo.albumCount">专辑 {{ searchState.artistInfo.albumCount }}</span>
          <span>共 {{ searchState.results.length }} 首</span>
        </div>
        <p
          v-if="searchState.artistInfo.desc"
          class="album-desc artist-desc"
          :class="{ expanded: artistDescExpanded }"
        >{{ cleanText(searchState.artistInfo.desc) }}</p>
        <button
          v-if="searchState.artistInfo.desc && String(searchState.artistInfo.desc).length > 90"
          type="button"
          class="btn-ghost btn-xs artist-desc-toggle"
          @click="artistDescExpanded = !artistDescExpanded"
        >{{ artistDescExpanded ? '收起简介' : '展开简介' }}</button>
        <div class="album-actions">
          <button
            class="btn-ghost btn-sm"
            type="button"
            :class="{ 'fav-active': artistFavorited }"
            @click="onToggleArtistFavorite"
          >
            {{ artistFavorited ? '已收藏歌手' : '收藏歌手' }}
          </button>
        </div>
      </div>
    </div>

    <div v-if="searchState.viewMode === 'playlist-detail' && searchState.playlistInfo" class="album-info card">
      <div class="album-cover-wrap">
        <CoverArt :src="searchState.playlistInfo.img" />
      </div>
      <div class="album-meta">
        <h2 class="album-name">{{ cleanText(searchState.playlistInfo.name) || '未命名歌单' }}</h2>
        <div class="album-tags">
          <span v-if="searchState.playlistInfo.author">创建者：{{ cleanText(searchState.playlistInfo.author) }}</span>
          <span v-if="searchState.playlistInfo.play_count">播放 {{ searchState.playlistInfo.play_count }}</span>
          <span>共 {{ searchState.playlistTotal || searchState.results.length }} 首</span>
        </div>
        <p v-if="searchState.playlistInfo.desc" class="album-desc">{{ cleanText(searchState.playlistInfo.desc) }}</p>
      </div>
    </div>

    <div
      v-if="searchState.viewMode === 'playlist-detail' && showPlaylistLoadBar"
      class="playlist-load-bar card"
      role="progressbar"
      :aria-valuenow="playlistLoadProgress"
      aria-valuemin="0"
      aria-valuemax="100"
      :aria-label="playlistLoadLabel"
    >
      <div class="playlist-load-meta">
        <span class="playlist-load-text">{{ playlistLoadLabel }}</span>
        <span v-if="!searchState.playlistLoading || searchState.results.length" class="playlist-load-percent">{{ playlistLoadProgress }}%</span>
      </div>
      <div class="playlist-load-track" :class="{ indeterminate: searchState.playlistLoading && !searchState.results.length }">
        <div class="playlist-load-fill" :style="{ width: `${playlistLoadProgress}%` }" />
      </div>
    </div>

    <div v-if="showAlbumGrid" class="album-results card">
      <div v-if="searchState.albumLoading" class="album-loading">正在搜索专辑...</div>
      <template v-else-if="searchState.albumResults.length">
        <div class="album-grid">
          <button
            v-for="item in searchState.albumResults"
            :key="`${item.source}-${item.id}`"
            class="album-card"
            @click="openAlbum(item)"
          >
            <div class="album-card-cover-wrap">
              <CoverArt :src="item.img" />
            </div>
            <div class="album-card-meta">
              <div class="album-card-name" :title="cleanText(item.name)">{{ cleanText(item.name) }}</div>
              <div class="album-card-artist" :title="cleanText(item.artist)">{{ cleanText(item.artist) || '未知歌手' }}</div>
              <div class="album-card-stats">
                <span v-if="item.count">{{ item.count }} 首</span>
                <span v-if="item.publishTime">{{ item.publishTime }}</span>
              </div>
            </div>
          </button>
        </div>
        <ListPager
          v-model:page="searchState.page"
          :total-pages="searchState.totalPages"
          :show-size="false"
          @change-page="onRemoteSearchPageChange"
        />
      </template>
        <div v-else-if="searchState.searched" class="empty">暂无专辑结果</div>
        <div v-else class="empty album-hint">输入专辑名或歌手后搜索</div>
    </div>

    <div v-if="showArtistGrid" class="album-results card">
      <div v-if="searchState.artistLoading" class="album-loading">正在搜索歌手...</div>
      <template v-else-if="searchState.artistResults.length">
        <div class="album-grid artist-grid">
          <button
            v-for="item in searchState.artistResults"
            :key="`${item.source}-${item.id}`"
            class="album-card artist-card"
            @click="openArtist(item)"
          >
            <div class="album-card-cover-wrap artist-card-cover">
              <CoverArt :src="item.img" />
            </div>
            <div class="album-card-meta">
              <div class="album-card-name" :title="cleanText(item.name)">{{ cleanText(item.name) }}</div>
              <div class="album-card-stats">
                <span v-if="item.songCount">{{ item.songCount }} 首</span>
                <span v-if="item.albumCount">{{ item.albumCount }} 张专辑</span>
              </div>
              <p v-if="item.desc" class="artist-card-desc" :title="cleanText(item.desc)">{{ cleanText(item.desc) }}</p>
            </div>
          </button>
        </div>
        <ListPager
          v-model:page="searchState.page"
          :total-pages="searchState.totalPages"
          :show-size="false"
          @change-page="onRemoteSearchPageChange"
        />
      </template>
      <div v-else-if="searchState.searched" class="empty">暂无歌手结果</div>
      <div v-else class="empty album-hint">输入歌手名后搜索</div>
    </div>

    <div v-if="showPlaylistGrid" class="album-results card">
      <div v-if="searchState.playlistLoading && !searchState.playlistResults.length" class="album-loading">正在搜索歌单...</div>
      <template v-else-if="searchState.playlistResults.length">
        <div class="album-grid">
          <button
            v-for="item in searchState.playlistResults"
            :key="`${item.source}-${item.id}`"
            class="album-card"
            @click="openPlaylist(item)"
          >
            <div class="album-card-cover-wrap">
              <CoverArt :src="item.img" />
            </div>
            <div class="album-card-meta">
              <div class="album-card-name" :title="cleanText(item.name)">{{ cleanText(item.name) }}</div>
              <div class="album-card-artist" :title="cleanText(item.author)">{{ cleanText(item.author) || '未知作者' }}</div>
              <div class="album-card-stats">
                <span v-if="item.total">{{ item.total }} 首</span>
                <span v-if="item.play_count">播放 {{ item.play_count }}</span>
              </div>
            </div>
          </button>
        </div>
        <ListPager
          v-model:page="searchState.page"
          :total-pages="searchState.totalPages"
          :show-size="false"
          @change-page="onRemoteSearchPageChange"
        />
      </template>
      <div v-else-if="searchState.searched" class="empty">暂无歌单结果</div>
      <div v-else class="empty album-hint">输入歌单名或关键词后搜索</div>
    </div>

    <div v-if="showSongBookGrid" class="album-results card">
      <div v-if="searchState.albumLoading && searchState.detailKind === 'book'" class="album-loading">正在打开书籍章节...</div>
      <template v-else>
        <div class="results-toolbar book-grid-toolbar">
          <span class="results-count">听书 · 共 {{ searchState.songBookResults.length }} 本（点开查看章节）</span>
        </div>
        <div class="album-grid">
          <button
            v-for="item in searchState.songBookResults"
            :key="`book-${item.source}-${item.id}`"
            class="album-card"
            type="button"
            :title="'打开章节：' + cleanText(item.name)"
            @click="openBook(item)"
          >
            <div class="album-card-cover-wrap">
              <CoverArt :src="item.img || item.picUrl" />
              <span class="album-card-badge">听书</span>
            </div>
            <div class="album-card-meta">
              <div class="album-card-name" :title="cleanText(item.name)">{{ cleanText(item.name) }}</div>
              <div class="album-card-artist" :title="cleanText(item.singer || item.artist)">
                {{ cleanText(item.singer || item.artist) || '未知作者' }}
              </div>
              <div class="album-card-stats">
                <span>查看章节</span>
              </div>
            </div>
          </button>
        </div>
        <ListPager
          v-if="!showSongResults && searchState.totalPages > 1"
          v-model:page="searchState.page"
          :total-pages="searchState.totalPages"
          :show-size="false"
          @change-page="onRemoteSearchPageChange"
        />
      </template>
    </div>

    <div v-if="showSongHintCard" class="album-results card">
      <div v-if="searchState.loading" class="album-loading">正在搜索歌曲...</div>
      <div v-else-if="searchState.searched" class="empty">暂无搜索结果</div>
      <div v-else class="empty album-hint">输入歌曲名或歌手后搜索</div>
    </div>

    <div v-else-if="showDetailTrackEmpty" class="album-results card">
      <div v-if="searchState.loading || searchState.playlistLoading || searchState.albumLoading" class="album-loading">
        {{ searchState.detailKind === 'book' ? '正在加载章节...' : '正在加载歌曲...' }}
      </div>
      <div v-else class="empty">{{ searchState.detailKind === 'book' ? '暂无章节' : '暂无歌曲' }}</div>
    </div>

    <div class="results card" v-if="showSongResults">
      <div class="results-toolbar">
        <span class="results-count">
          共 {{
            searchState.viewMode === 'playlist-detail'
              ? (searchState.playlistTotal || searchState.results.length)
              : searchState.results.length
          }}
          {{ searchState.detailKind === 'book' ? '章' : '首' }}
          <template v-if="isDetailTrackPaging && showPagination"> · 第 {{ albumTrackPage }}/{{ albumTrackTotalPages }} 页</template>
          <template v-else-if="showRemoteSearchPager"> · 第 {{ searchState.page }}/{{ searchState.totalPages }} 页</template>
          <template v-if="searchState.viewMode === 'playlist-detail' && searchState.playlistLoadingMore"> · 加载剩余歌曲...</template>
          <template v-if="selectedCount"> · 已选 {{ selectedCount }}</template>
        </span>
        <label class="mobile-select-all">
          <input type="checkbox" :checked="allSelected" :indeterminate.prop="someSelected && !allSelected" @change="toggleSelectAll" />
          全选
        </label>
        <div class="results-actions">
          <div class="dl-wrap batch-dl-wrap">
            <button
              :class="searchState.viewMode === 'playlist-detail' ? 'btn-ghost btn-sm' : 'btn-primary btn-sm'"
              :disabled="!selectedCount || batchDownloading"
              @click.stop="toggleBatchQualityMenu($event)"
            >
              {{ batchDownloading ? '创建中...' : `批量下载${selectedCount ? ` (${selectedCount})` : ''}` }}
            </button>
            <div class="quality-menu" v-if="showBatchQualityMenu" :style="batchMenuStyle" @click.stop>
              <div class="quality-menu-title">批量音质：仅列出所选歌曲实际支持的音质</div>
              <template v-if="batchQualities.length">
                <button
                  v-for="q in batchQualities"
                  :key="q"
                  class="quality-option"
                  @click="downloadSelected(q)"
                >{{ getQualityLabel(q) }}</button>
              </template>
              <div v-else class="quality-empty">所选歌曲暂无可用音质信息</div>
            </div>
          </div>
          <div
            v-if="searchState.viewMode === 'playlist-detail'"
            class="dl-wrap batch-dl-wrap"
          >
            <button
              class="btn-primary btn-sm"
              :disabled="!searchState.results.length || pacedBusy || searchState.playlistLoadingMore"
              @click.stop="togglePacedQualityMenu($event)"
              title="整单循序下载，无需勾选；可设每批数量与间隔"
            >
              {{ pacedBusy ? '创建中…' : `下载歌单 (${searchState.results.length})` }}
            </button>
            <div class="quality-menu" v-if="showPacedQualityMenu" :style="pacedMenuStyle" @click.stop>
              <div class="quality-menu-title">整单循序下载：选择目标音质</div>
              <template v-if="pacedQualities.length">
                <button
                  v-for="q in pacedQualities"
                  :key="q"
                  class="quality-option"
                  @click="openPacedDialog(q)"
                >{{ getQualityLabel(q) }}</button>
              </template>
              <div v-else class="quality-empty">暂无可用音质信息</div>
            </div>
          </div>
          <button
            class="btn-ghost btn-sm"
            :disabled="!selectedCount"
            @click="addSelectedToPlaylist"
          >
            加入歌单{{ selectedCount ? ` (${selectedCount})` : '' }}
          </button>
          <button
            v-if="searchState.viewMode === 'playlist-detail'"
            class="btn-ghost btn-sm"
            :disabled="!searchState.results.length || searchState.playlistLoading || searchState.playlistLoadingMore || importingPlaylist"
            @click="importCurrentPlaylistToLibrary"
          >
            {{ importingPlaylist ? '导入中...' : '导入到音乐库' }}
          </button>
          <button class="btn-ghost btn-sm" @click="addAllToQueue">全部加入列表</button>
          <button
            v-if="hasDlnaCastActivity"
            class="btn-ghost btn-sm"
            :disabled="!castBatchCount"
            @click="addBatchToCast"
          >
            {{ selectedCount ? `加入投屏 (${selectedCount})` : '全部加入投屏' }}
          </button>
          <button class="btn-primary btn-sm" @click="playAll">播放全部</button>
        </div>
      </div>
      <div v-if="pacedJob && (pacedJob.status === 'active' || pacedJob.status === 'paused')" class="paced-job-wrap">
        <PlaylistPacedJobPanel
          :job="pacedJob"
          @updated="onPacedJobUpdated"
          @cancelled="onPacedJobCancelled"
          @toast="({ text, type }) => showToast(text, type)"
        />
      </div>
      <div class="result-header" :class="{ 'show-cast': hasDlnaCastActivity }">
        <span class="col-check">
          <input type="checkbox" :checked="allSelected" :indeterminate.prop="someSelected && !allSelected" @change="toggleSelectAll" title="全选" />
        </span>
        <span class="col-index">#</span>
        <span class="col-name">歌曲</span>
        <span class="col-singer">歌手</span>
        <span class="col-album">专辑</span>
        <span class="col-duration">时长</span>
        <span class="col-play">试听</span>
        <span class="col-queue">列表</span>
        <span v-if="hasDlnaCastActivity" class="col-cast">投屏</span>
        <span class="col-action">操作</span>
      </div>
      <div
        ref="trackListContainerRef"
        class="result-list-body"
        :class="{ 'is-virtual': trackListUseVirtual }"
        @scroll="onTrackListScroll"
      >
        <div
          class="result-list-spacer"
          :style="{ paddingTop: `${trackListPaddingTop}px`, paddingBottom: `${trackListPaddingBottom}px` }"
        >
      <TrackResultRow
        v-for="{ item, i } in displayRows" :key="trackSelectKey(item, i)"
        :item="item"
        :index="i"
        :selected="isSelected(item, i)"
        :playing="isPlayingItem(item)"
        :paused="isPaused"
        :loading="loadingPlay === item.id"
        :in-queue="isInQueue(item, searchState.activeSource)"
        :show-cast="hasDlnaCastActivity"
        :in-cast-queue="isInCastQueue(item, searchState.activeSource)"
        :show-playlist-pick="Boolean(playlistPickTarget)"
        :quality-menu-open="qualityMenuId === trackSelectKey(item, i)"
        :menu-style="menuStyle"
        @toggle-select="toggleSelect(item, i)"
        @toggle-play="togglePlay(item)"
        @add-queue="addOneToQueue(item)"
        @add-cast="addOneToCast(item)"
        @add-playlist="addToPlaylist(item)"
        @toggle-quality-menu="toggleQualityMenu(item, i, $event)"
        @download="downloadOne(item, $event)"
      />
        </div>
      </div>

      <ListPager
        v-if="isDetailTrackPaging && showPagination"
        v-model:page="albumTrackPage"
        v-model:page-size="albumTrackPageSize"
        :total="searchState.results.length"
        :total-pages="albumTrackTotalPages"
      />

      <ListPager
        v-if="showRemoteSearchPager"
        v-model:page="searchState.page"
        :total-pages="searchState.totalPages"
        :show-size="false"
        @change-page="onRemoteSearchPageChange"
      />
    </div>

    <div v-if="toast" class="toast" :class="toast.type">{{ toast.text }}</div>

    <ConfirmModal
      :open="Boolean(importConfirm)"
      title="导入到音乐库歌单"
      :message="importConfirm?.message || ''"
      :hint="importConfirm?.hint || ''"
      :cover="importConfirm?.cover || ''"
      confirm-text="导入"
      :busy="importingPlaylist"
      busy-text="导入中…"
      @cancel="closeImportConfirm"
      @confirm="confirmImportPlaylist"
    />

    <BatchQualityDialog
      :plan="batchDialog"
      :preferred-label="batchPreferredLabel"
      :playlist-name="searchState.viewMode === 'playlist-detail' ? (cleanText(searchState.playlistInfo?.name) || '') : ''"
      :busy="batchDownloading"
      :default-batch-size="pacedDefaults.batchSize"
      :default-interval-hours="pacedDefaults.intervalHours"
      @cancel="closeBatchDialog"
      @confirm="handleBatchConfirm"
    />

    <PlaylistPacedDownloadDialog
      :open="Boolean(pacedDialog)"
      :total-count="searchState.results.length"
      :preferred="pacedDialog?.preferred || '320k'"
      :preferred-label="pacedPreferredLabel"
      :playlist-name="cleanText(searchState.playlistInfo?.name) || '歌单'"
      :default-batch-size="pacedDefaults.batchSize"
      :default-interval-hours="pacedDefaults.intervalHours"
      :busy="pacedBusy"
      @cancel="pacedDialog = null"
      @confirm="handlePacedConfirm"
    />

    <PickPlaylistModal
      v-if="pickPlaylistTracks?.length"
      :tracks="pickPlaylistTracks"
      :source="searchState.activeSource"
      @close="pickPlaylistTracks = null"
      @added="onBatchPlaylistAdded"
    />
  </div>
</template>

<script setup>
defineOptions({ name: 'Search' })
import { ref, computed, onMounted, onActivated, onUnmounted, watch, nextTick } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import BatchQualityDialog from '../components/BatchQualityDialog.vue'
import PlaylistPacedDownloadDialog from '../components/PlaylistPacedDownloadDialog.vue'
import ConfirmModal from '../components/ConfirmModal.vue'
import CoverArt from '../components/CoverArt.vue'
import ListPager from '../components/ListPager.vue'
import SearchInput from '../components/SearchInput.vue'
import { SEARCH_HISTORY_KEYS } from '../composables/useSearchHistory.js'
import TrackResultRow from '../components/TrackResultRow.vue'
import PickPlaylistModal from '../components/PickPlaylistModal.vue'
import { useBatchDownload, formatBatchDownloadToast } from '../composables/useBatchDownload.js'
import { usePacedJobUi, formatPacedStartToast } from '../composables/usePacedJobUi.js'
import PlaylistPacedJobPanel from '../components/PlaylistPacedJobPanel.vue'
import { useTrackListView } from '../composables/useTrackListView.js'
import { useProgressiveTrackCovers } from '../composables/useProgressiveTrackCovers.js'
import { api } from '../api.js'
import { assertActiveSourceForDownload } from '../stores/downloadGuard.js'
import { searchState, loadSearchSources, pendingOpenAlbum, pendingOpenArtist } from '../stores/search.js'
import {
  loadingPlay, isPaused, isPlayingItem, playItem, addToQueue, isInQueue,
  hasDlnaCastActivity, isInCastQueue, requestAddToCastQueue, requestAddManyToCastQueue,
} from '../stores/player.js'
import { getQualityLabel } from '../utils/quality.js'
import { platformLabel } from '../utils/platforms.js'
import { cleanText, cleanTrackItem, formatArtists } from '../utils/text.js'
import { getAudiobookAlbumId, splitAudiobookSearchResults } from '../utils/audiobook.js'
import {
  trackSelectKey,
  buildDownloadTask,
  buildBatchDownloadTasks,
} from '../utils/musicPayload.js'
import { useQualityMenuPosition } from '../utils/qualityMenu.js'
import {
  playlistPickTarget,
  addToPickingPlaylist,
  addTracksToPickingPlaylist,
  importPlaylistFromLoaded,
  isFavoriteAlbum,
  toggleFavoriteAlbum,
  isFavoriteArtist,
  toggleFavoriteArtist,
} from '../stores/library.js'

const route = useRoute()
const router = useRouter()
const searchInputRef = ref(null)
const MAX_PLAYLIST_QUEUE = 100
const toast = ref(null)
const artistDescExpanded = ref(false)
const importingPlaylist = ref(false)
const importConfirm = ref(null)
const qualityMenuId = ref(null)
const showBatchQualityMenu = ref(false)
const showPacedQualityMenu = ref(false)
const selectedKeys = ref(new Set())
const pickPlaylistTracks = ref(null)
const pacedDialog = ref(null)
const pacedBusy = ref(false)
const { menuStyle, positionMenu, clearMenuPosition } = useQualityMenuPosition()
const { menuStyle: batchMenuStyle, positionMenu: positionBatchMenu, clearMenuPosition: clearBatchMenuPosition } = useQualityMenuPosition()
const { menuStyle: pacedMenuStyle, positionMenu: positionPacedMenu, clearMenuPosition: clearPacedMenuPosition } = useQualityMenuPosition()

function resolveSearchPacedJobId() {
  const src = searchState.activeSource || ''
  if (searchState.viewMode === 'playlist-detail') {
    const info = searchState.playlistInfo || {}
    const id = info.id || info.listId || info.sourceListId || info.url || info.name || ''
    return `search:${src}:${id}`
  }
  if (searchState.viewMode === 'album-detail') {
    const info = searchState.albumInfo || {}
    const id = info.id || info.albumId || info.name || ''
    return `album:${src}:${id}`
  }
  if (searchState.viewMode === 'artist-detail') {
    const info = searchState.artistInfo || {}
    const id = info.id || info.name || ''
    return `artist:${src}:${id}`
  }
  return ''
}

function searchPacedJobName() {
  if (searchState.viewMode === 'playlist-detail') return cleanText(searchState.playlistInfo?.name) || '歌单'
  if (searchState.viewMode === 'album-detail') {
    if (searchState.detailKind === 'book') return cleanText(searchState.albumInfo?.name) || '听书'
    return cleanText(searchState.albumInfo?.name) || '专辑'
  }
  if (searchState.viewMode === 'artist-detail') return cleanText(searchState.artistInfo?.name) || '歌手'
  return '批量下载'
}

const {
  pacedJob,
  setPacedJob,
  refreshPacedJob,
  onPacedJobUpdated,
  onPacedJobCancelled,
} = usePacedJobUi({ getPlaylistId: resolveSearchPacedJobId })

const {
  batchDialog,
  batchDownloading,
  pacedDefaults,
  loadPacedDefaults,
  startBatchDownload,
  confirmBatchDialog,
  closeBatchDialog,
  getBatchQualities,
} = useBatchDownload({
  getSource: () => searchState.activeSource,
  getPlaylistName: searchPacedJobName,
  getPlaylistId: resolveSearchPacedJobId,
  getAlbumMeta: () => {
    if (searchState.viewMode !== 'album-detail' || !searchState.albumInfo) return null
    return searchState.albumInfo
  },
  onCompleted: (count, summary) => {
    if (summary?.job) setPacedJob(summary.job)
    showToast(formatBatchDownloadToast(count, summary), 'success')
    clearSelection()
  },
  onError: (e) => showToast(e.message, 'error'),
})

const selectedCount = computed(() => selectedKeys.value.size)
const allSelected = computed(() =>
  searchState.results.length > 0 && searchState.results.every((item, i) => selectedKeys.value.has(trackSelectKey(item, i)))
)
const someSelected = computed(() => selectedCount.value > 0)
const selectedItems = computed(() =>
  searchState.results.filter((item, i) => selectedKeys.value.has(trackSelectKey(item, i)))
)
const batchQualities = computed(() => getBatchQualities(selectedItems.value))
const batchPreferredLabel = computed(() => {
  const q = batchDialog.value?.preferred
  return q ? getQualityLabel(q) : ''
})
const pacedQualities = computed(() => getBatchQualities(searchState.results))
const pacedPreferredLabel = computed(() => {
  const q = pacedDialog.value?.preferred
  return q ? getQualityLabel(q) : ''
})
const searchPlaylistJobId = computed(() => resolveSearchPacedJobId())

const isDetailTrackPaging = computed(() =>
  searchState.viewMode === 'album-detail'
  || searchState.viewMode === 'artist-detail'
  || searchState.viewMode === 'playlist-detail',
)

const {
  page: albumTrackPage,
  totalPages: albumTrackTotalPages,
  pageSize: albumTrackPageSize,
  displayRows,
  containerRef: trackListContainerRef,
  useVirtual: trackListUseVirtual,
  paddingTop: trackListPaddingTop,
  paddingBottom: trackListPaddingBottom,
  onScroll: onTrackListScroll,
  resetView: resetAlbumTrackPage,
  showPagination,
  measureViewport,
} = useTrackListView(() => searchState.results, {
  paginateWhen: () => isDetailTrackPaging.value,
})

const showRemoteSearchPager = computed(() =>
  searchState.totalPages > 1
  && searchState.viewMode !== 'album-detail'
  && searchState.viewMode !== 'artist-detail'
  && searchState.viewMode !== 'playlist-detail',
)

useProgressiveTrackCovers(() => displayRows.value, {
  getSource: () => searchState.activeSource,
  enabled: () => (
    searchState.viewMode === 'playlist-detail'
    || searchState.viewMode === 'album-detail'
    || searchState.viewMode === 'artist-detail'
  ),
})

const searchPlaceholder = computed(() => {
  if (searchState.searchMode === 'album') return '搜索专辑名、歌手...'
  if (searchState.searchMode === 'artist') return '搜索歌手名...'
  if (searchState.searchMode === 'playlist') return '搜索歌单名、关键词...'
  return '搜索歌曲、歌手...'
})

const isSearching = computed(() => {
  if (searchState.searchMode === 'album') return searchState.albumLoading
  if (searchState.searchMode === 'artist') return searchState.artistLoading
  if (searchState.searchMode === 'playlist') {
    return searchState.playlistLoading || searchState.playlistLoadingMore
  }
  return searchState.loading
})
const showAlbumGrid = computed(() =>
  searchState.searchMode === 'album' && searchState.viewMode !== 'album-detail',
)
const showArtistGrid = computed(() =>
  searchState.searchMode === 'artist' && searchState.viewMode !== 'artist-detail',
)
const showSongBookGrid = computed(() =>
  searchState.searchMode === 'song'
  && searchState.viewMode === 'list'
  && searchState.songBookResults.length > 0,
)
const showPlaylistGrid = computed(() =>
  searchState.searchMode === 'playlist' && searchState.viewMode !== 'playlist-detail',
)
const showPlaylistLoadBar = computed(() =>
  searchState.viewMode === 'playlist-detail'
  && (searchState.playlistLoading || searchState.playlistLoadingMore),
)
const playlistLoadProgress = computed(() => {
  const total = searchState.playlistTotal || 0
  const loaded = searchState.results.length
  if (searchState.playlistLoading && !loaded) return 0
  if (!total) return searchState.playlistLoadingMore ? 60 : 100
  const pct = Math.round((loaded / total) * 100)
  if (searchState.playlistLoadingMore) return Math.min(95, Math.max(pct, 8))
  return Math.min(100, pct)
})
const playlistLoadLabel = computed(() => {
  const total = searchState.playlistTotal || 0
  const loaded = searchState.results.length
  if (searchState.playlistLoading && !loaded) return '正在解析歌单...'
  if (searchState.playlistLoadingMore) {
    return total
      ? `已加载 ${loaded} / ${total} 首，继续加载剩余歌曲...`
      : '正在加载剩余歌曲...'
  }
  return '歌单加载完成'
})
const showSongResults = computed(() =>
  searchState.results.length > 0
  && (
    searchState.searchMode === 'song'
    || searchState.viewMode === 'album-detail'
    || searchState.viewMode === 'artist-detail'
    || searchState.viewMode === 'playlist-detail'
  ),
)
const showSongHintCard = computed(() =>
  searchState.searchMode === 'song'
  && searchState.viewMode !== 'album-detail'
  && searchState.viewMode !== 'artist-detail'
  && searchState.viewMode !== 'playlist-detail'
  && !showSongResults.value
  && !showSongBookGrid.value,
)
const showDetailTrackEmpty = computed(() =>
  (searchState.viewMode === 'album-detail'
    || searchState.viewMode === 'artist-detail'
    || searchState.viewMode === 'playlist-detail')
  && !showSongResults.value,
)

function getSelectedEntries() {
  return searchState.results
    .map((item, index) => ({ item, key: trackSelectKey(item, index) }))
    .filter(({ key }) => selectedKeys.value.has(key))
}

onMounted(() => {
  loadSearchSources(api).catch(() => {})
  loadPacedDefaults()
  refreshPacedJob()
  document.addEventListener('click', closeMenus)
  consumePendingOpenAlbum().catch(() => {})
  consumePendingOpenArtist().catch(() => {})
})

onActivated(() => {
  consumePendingOpenAlbum().catch(() => {})
  consumePendingOpenArtist().catch(() => {})
})

watch(pendingOpenAlbum, (item) => {
  if (item?.id) consumePendingOpenAlbum().catch(() => {})
})

watch(pendingOpenArtist, (item) => {
  if (item?.id) consumePendingOpenArtist().catch(() => {})
})

watch(() => route.query.openAlbum, (id) => {
  if (id) consumePendingOpenAlbum().catch(() => {})
})

watch(() => [searchState.viewMode, searchPlaylistJobId.value], () => {
  refreshPacedJob()
})

watch(() => searchState.results.length, () => {
  nextTick(() => measureViewport())
})

onUnmounted(() => {
  document.removeEventListener('click', closeMenus)
  cancelSongSearch()
  cancelAlbumSearch()
  cancelAlbumOpen()
  cancelArtistSearch()
  cancelArtistOpen()
  cancelPlaylistSearch()
  cancelPlaylistOpen()
  cancelMatchOnline()
})

function isSelected(item, i) {
  return selectedKeys.value.has(trackSelectKey(item, i))
}

function toggleSelect(item, i) {
  const key = trackSelectKey(item, i)
  const next = new Set(selectedKeys.value)
  if (next.has(key)) next.delete(key)
  else next.add(key)
  selectedKeys.value = next
}

function toggleSelectAll() {
  if (allSelected.value) {
    selectedKeys.value = new Set()
    return
  }
  selectedKeys.value = new Set(searchState.results.map((item, i) => trackSelectKey(item, i)))
}

function clearSelection() {
  selectedKeys.value = new Set()
}

function toggleQualityMenu(item, i, event) {
  showBatchQualityMenu.value = false
  clearBatchMenuPosition()
  showPacedQualityMenu.value = false
  clearPacedMenuPosition()
  const key = trackSelectKey(item, i)
  if (qualityMenuId.value === key) {
    qualityMenuId.value = null
    clearMenuPosition()
    return
  }
  qualityMenuId.value = key
  positionMenu(event?.currentTarget, { align: 'right' })
}

function toggleBatchQualityMenu(event) {
  if (!selectedCount.value) return
  qualityMenuId.value = null
  clearMenuPosition()
  showPacedQualityMenu.value = false
  clearPacedMenuPosition()
  showBatchQualityMenu.value = !showBatchQualityMenu.value
  if (showBatchQualityMenu.value) {
    positionBatchMenu(event?.currentTarget, { align: 'left' })
  } else {
    clearBatchMenuPosition()
  }
}

function togglePacedQualityMenu(event) {
  if (!searchState.results.length) return
  qualityMenuId.value = null
  clearMenuPosition()
  showBatchQualityMenu.value = false
  clearBatchMenuPosition()
  showPacedQualityMenu.value = !showPacedQualityMenu.value
  if (showPacedQualityMenu.value) {
    positionPacedMenu(event?.currentTarget, { align: 'left' })
  } else {
    clearPacedMenuPosition()
  }
}

function closeMenus() {
  qualityMenuId.value = null
  showBatchQualityMenu.value = false
  showPacedQualityMenu.value = false
  clearMenuPosition()
  clearBatchMenuPosition()
  clearPacedMenuPosition()
}

function openPacedDialog(quality) {
  closeMenus()
  pacedDialog.value = { preferred: quality }
}

async function handlePacedConfirm(payload) {
  const preferred = pacedDialog.value?.preferred || '320k'
  const entries = searchState.results.map((item, i) => ({
    item,
    key: trackSelectKey(item, i),
  }))
  if (!entries.length) return
  if (!(await assertActiveSourceForDownload())) return

  pacedBusy.value = true
  try {
    const { tasks, skippedCount } = buildBatchDownloadTasks(entries, searchState.activeSource, {
      preferredQuality: preferred,
      strategy: payload.strategy,
      floorQuality: payload.floorQuality,
    })
    if (!tasks.length) {
      showToast(skippedCount ? '所选歌曲均无要求音质，未创建任务' : '没有可下载的歌曲', 'error')
      return
    }
    const res = await api.download.createPlaylistJob({
      playlistId: searchPlaylistJobId.value,
      playlistName: cleanText(searchState.playlistInfo?.name) || '歌单',
      batchSize: payload.batchSize,
      intervalHours: payload.intervalHours,
      saveListFolder: payload.saveListFolder,
      preferredQuality: preferred,
      strategy: payload.strategy,
      floorQuality: payload.floorQuality,
      tasks,
    })
    pacedDialog.value = null
    if (res?.job) setPacedJob(res.job)
    showToast(formatPacedStartToast(res?.job, { skippedCount }), 'success')
    try {
      await api.settings.update({
        'download.playlistBatchSize': String(payload.batchSize),
        'download.playlistIntervalHours': String(payload.intervalHours),
      })
      pacedDefaults.value = {
        batchSize: payload.batchSize,
        intervalHours: payload.intervalHours,
      }
    } catch {}
  } catch (e) {
    showToast(e.message || '创建失败', 'error')
  } finally {
    pacedBusy.value = false
  }
}

async function togglePlay(item) {
  try {
    await playItem(item, searchState.activeSource)
  } catch (e) {
    showToast(e.message || '试听失败', 'error')
  }
}

function addOneToQueue(item) {
  if (isInQueue(item, searchState.activeSource)) {
    showToast('已在试听列表', 'info')
    return
  }
  addToQueue(item, searchState.activeSource)
  showToast(`已加入列表: ${item.name}`, 'success')
}

async function addOneToCast(item) {
  try {
    const res = await requestAddToCastQueue(item, searchState.activeSource)
    if (res?.reason === 'cancelled') return
    if (res?.already) {
      showToast('已在投屏列表', 'info')
      return
    }
    if (!res?.ok) {
      showToast(res?.reason === 'inactive' ? '当前没有投屏' : '加入投屏失败', 'error')
      return
    }
    showToast(`已加入投屏: ${item.name}`, 'success')
  } catch (e) {
    showToast(e.message || '加入投屏失败', 'error')
  }
}

const castBatchCount = computed(() => (
  selectedCount.value || Math.min(searchState.results.length, MAX_PLAYLIST_QUEUE)
))

async function addBatchToCast() {
  const items = selectedCount.value
    ? selectedItems.value
    : searchState.results.slice(0, MAX_PLAYLIST_QUEUE)
  if (!items.length) return
  try {
    const res = await requestAddManyToCastQueue(
      items.map((item) => ({ item, source: searchState.activeSource })),
    )
    if (res?.reason === 'cancelled') return
    if (!res?.ok && !res?.added) {
      showToast(
        res?.already ? '所选歌曲已在投屏列表' : (res?.reason === 'inactive' ? '当前没有投屏' : '加入投屏失败'),
        res?.already ? 'info' : 'error',
      )
      return
    }
    const tip = res.skipped
      ? `已加入投屏 ${res.added} 首（跳过 ${res.skipped} 首）`
      : `已加入投屏 ${res.added} 首`
    showToast(tip, 'success')
  } catch (e) {
    showToast(e.message || '加入投屏失败', 'error')
  }
}

function addAllToQueue() {
  let added = 0
  const items = searchState.results.slice(0, MAX_PLAYLIST_QUEUE)
  for (const item of items) {
    if (!isInQueue(item, searchState.activeSource)) {
      addToQueue(item, searchState.activeSource)
      added++
    }
  }
  const tip = searchState.results.length > MAX_PLAYLIST_QUEUE
    ? `已加入 ${added} 首（仅前 ${MAX_PLAYLIST_QUEUE} 首，共 ${searchState.results.length} 首）`
    : (added ? `已加入 ${added} 首` : '全部已在列表中')
  showToast(tip, added ? 'success' : 'info')
}

async function playAll() {
  if (!searchState.results.length) return
  const items = searchState.results.slice(0, MAX_PLAYLIST_QUEUE)
  for (const item of items) {
    addToQueue(item, searchState.activeSource)
  }
  try {
    await playItem(items[0], searchState.activeSource)
    const tip = searchState.results.length > MAX_PLAYLIST_QUEUE
      ? `开始播放，已加入前 ${MAX_PLAYLIST_QUEUE} 首（共 ${searchState.results.length} 首）`
      : `开始播放，共 ${items.length} 首`
    showToast(tip, 'success')
  } catch (e) {
    showToast(e.message || '播放失败', 'error')
  }
}

function switchSearchMode(mode) {
  if (searchState.searchMode === mode) return
  searchState.searchMode = mode
  searchState.viewMode = 'list'
  searchState.detailKind = ''
  searchState.page = 1
  searchState.results = []
  searchState.songBookResults = []
  searchState.savedSongResults = []
  searchState.albumResults = []
  searchState.albumInfo = null
  searchState.artistResults = []
  searchState.artistInfo = null
  searchState.playlistResults = []
  searchState.playlistInfo = null
  searchState.playlistImportId = ''
  searchState.playlistTotal = 0
  searchState.searched = false
  resetAlbumTrackPage()
  clearSelection()
  closeMenus()
}

function switchSource(key) {
  if (searchState.activeSource === key) return
  searchState.activeSource = key
  searchState.page = 1
  searchState.viewMode = 'list'
  searchState.detailKind = ''
  searchState.albumInfo = null
  searchState.artistInfo = null
  searchState.playlistInfo = null
  searchState.playlistImportId = ''
  // 切平台先保留旧列表，等新结果回来再替换，避免 QQ 风控等待时长时间空白
  searchState.songBookResults = []
  searchState.savedSongResults = []
  searchState.albumResults = []
  searchState.artistResults = []
  searchState.playlistResults = []
  searchState.playlistTotal = 0
  clearSelection()
  closeMenus()
  // 历史为全平台共享，切源后刷新面板数据
  searchInputRef.value?.refreshHistory?.()
  if (searchState.keyword.trim()) doSearch()
}

let searchSeq = 0
let songSearchAbort = null
let albumSearchAbort = null
let albumOpenAbort = null
let artistSearchAbort = null
let artistOpenAbort = null
let playlistSearchAbort = null
let playlistOpenAbort = null
let matchOnlineSeq = 0
let matchOnlineAbort = null
let matchOnlineTimer = null
let lastMatchedBatchSig = ''
let lastMatchedMap = null
const MATCH_ONLINE_DEBOUNCE_MS = 140

function cancelMatchOnline() {
  if (matchOnlineTimer) {
    clearTimeout(matchOnlineTimer)
    matchOnlineTimer = null
  }
  matchOnlineAbort?.abort()
  matchOnlineAbort = null
}

function applyLibraryMatchResults(list, matches) {
  for (let i = 0; i < list.length; i++) {
    const item = list[i]
    const key = trackSelectKey(item, i)
    const hit = matches[key]
    if (hit?.path) {
      item._inLibrary = true
      item._libraryPath = hit.path
      item._libraryPaths = Array.isArray(hit.paths) ? hit.paths : [hit.path]
    } else {
      item._inLibrary = false
      item._libraryPath = ''
      item._libraryPaths = []
    }
  }
}

function singerTextForMatch(item) {
  const raw = item?.singer ?? item?.artist ?? ''
  if (Array.isArray(raw)) {
    return formatArtists(raw.map((p) => (typeof p === 'string' ? p : (p?.name || ''))).filter(Boolean).join(' / '))
  }
  if (raw && typeof raw === 'object') return formatArtists(raw.name || '')
  return formatArtists(raw)
}

/** 搜索/详情结果出来后，防抖+同批次去重，用库索引标「已在库」与本地路径（不扫盘） */
async function runEnrichResultsLibraryMatch(list, seq) {
  if (seq !== matchOnlineSeq || searchState.results !== list) return
  if (!Array.isArray(list) || !list.length) return

  const payload = []
  const seenKeys = new Set()
  const sigParts = []
  for (let i = 0; i < Math.min(list.length, 120); i++) {
    const item = list[i]
    const name = cleanText(item?.name || item?.title || '')
    if (!name) continue
    const key = trackSelectKey(item, i)
    const singer = singerTextForMatch(item)
    if (seenKeys.has(key)) continue
    seenKeys.add(key)
    payload.push({ key, name, singer })
    sigParts.push(`${key}\x1f${name}\x1f${singer}`)
  }
  if (!payload.length) return

  const batchSig = sigParts.join('\x1e')
  if (batchSig === lastMatchedBatchSig && lastMatchedMap) {
    applyLibraryMatchResults(list, lastMatchedMap)
    return
  }

  const controller = new AbortController()
  matchOnlineAbort = controller
  try {
    const res = await api.library.matchOnline(payload, { signal: controller.signal })
    if (seq !== matchOnlineSeq || searchState.results !== list) return
    const matches = res?.matches || {}
    lastMatchedBatchSig = batchSig
    lastMatchedMap = matches
    applyLibraryMatchResults(list, matches)
  } catch (e) {
    if (isAbortedError(e)) return
  } finally {
    if (matchOnlineAbort === controller) matchOnlineAbort = null
  }
}

function enrichResultsLibraryMatch(list) {
  cancelMatchOnline()
  const seq = ++matchOnlineSeq
  if (!Array.isArray(list) || !list.length) return
  matchOnlineTimer = setTimeout(() => {
    matchOnlineTimer = null
    runEnrichResultsLibraryMatch(list, seq)
  }, MATCH_ONLINE_DEBOUNCE_MS)
}

watch(
  () => searchState.results,
  (list) => {
    enrichResultsLibraryMatch(list)
  },
)

function cancelSongSearch() {
  songSearchAbort?.abort()
  songSearchAbort = null
}

function cancelAlbumSearch() {
  albumSearchAbort?.abort()
  albumSearchAbort = null
}

function cancelAlbumOpen() {
  albumOpenAbort?.abort()
  albumOpenAbort = null
}

function cancelArtistSearch() {
  artistSearchAbort?.abort()
  artistSearchAbort = null
}

function cancelArtistOpen() {
  artistOpenAbort?.abort()
  artistOpenAbort = null
}

function cancelPlaylistSearch() {
  playlistSearchAbort?.abort()
  playlistSearchAbort = null
}

function cancelPlaylistOpen() {
  playlistOpenAbort?.abort()
  playlistOpenAbort = null
}

function isAbortedError(e) {
  return e?.aborted || e?.name === 'AbortError' || e?.message === '请求已取消'
}

/** 远端搜索翻页：先写入页码再请求，避免 v-model 与 change-page 时序导致仍打旧页 */
function onRemoteSearchPageChange(page) {
  const next = Math.max(1, Number(page) || 1)
  searchState.page = next
  return doSearch({ keepPage: true })
}

function searchListSignature(list) {
  if (!Array.isArray(list) || !list.length) return ''
  return list.slice(0, 10).map((item) => `${item?.source || ''}:${item?.id || item?.songId || ''}`).join('|')
}

/** 空页 / 与上一页完全相同 → 收紧总页，避免假分页一直可翻却内容不变 */
function resolveRemoteTotalPages(page, list, reportedPages, prevList) {
  let total = Math.max(1, Number(reportedPages) || 1)
  const pageNum = Math.max(1, Number(page) || 1)
  if (pageNum > 1 && (!list || !list.length)) {
    total = Math.max(1, pageNum - 1)
    searchState.page = total
    return total
  }
  const sig = searchListSignature(list)
  const prevSig = searchListSignature(prevList)
  if (pageNum > 1 && sig && prevSig && sig === prevSig) {
    total = Math.max(1, pageNum - 1)
    searchState.page = total
    return total
  }
  if (pageNum > total) total = pageNum
  return total
}

async function doSearch({ keepPage = false } = {}) {
  searchInputRef.value?.remember?.()
  if (!searchState.keyword.trim() || !searchState.activeSource) return
  if (!keepPage) searchState.page = 1
  if (searchState.searchMode === 'album') {
    searchState.viewMode = 'list'
    searchState.albumInfo = null
    searchState.results = []
    return doAlbumSearch()
  }
  if (searchState.searchMode === 'artist') {
    searchState.viewMode = 'list'
    searchState.artistInfo = null
    searchState.results = []
    return doArtistSearch()
  }
  if (searchState.searchMode === 'playlist') {
    searchState.viewMode = 'list'
    searchState.playlistInfo = null
    searchState.results = []
    return doPlaylistSearch()
  }

  cancelSongSearch()
  const controller = new AbortController()
  songSearchAbort = controller
  const seq = ++searchSeq
  const source = searchState.activeSource
  const keyword = searchState.keyword.trim()
  const page = searchState.page

  searchState.loading = true
  searchState.searched = true
  searchState.viewMode = 'list'
  searchState.detailKind = ''
  searchState.albumInfo = null
  searchState.songBookResults = []
  searchState.savedSongResults = []
  resetAlbumTrackPage()
  clearSelection()
  closeMenus()
  const prevSongList = searchState.results
  try {
    const res = await api.search.search(keyword, source, page, { signal: controller.signal })
    if (seq !== searchSeq || source !== searchState.activeSource) return
    const data = res.data
    let list = []
    let reportedPages = 1
    if (Array.isArray(data)) {
      list = data.map(cleanTrackItem)
      reportedPages = 1
    } else if (data?.list) {
      list = data.list.map(cleanTrackItem)
      reportedPages = data.allPage || data.totalPage || 1
    } else {
      list = []
      reportedPages = 1
    }
    const totalPages = resolveRemoteTotalPages(page, list, reportedPages, prevSongList)
    // 翻到重复页：保留原列表，不把「假下一页」盖上去
    if (page > 1 && totalPages < page) {
      searchState.totalPages = totalPages
      showToast('没有更多结果了', 'info')
      return
    }
    const { books, songs } = splitAudiobookSearchResults(list)
    searchState.songBookResults = books
    searchState.results = songs
    searchState.totalPages = totalPages
    // QQ 风控空结果单独提示；其它平台成功但空列表走页面空态即可
    if (!songs.length && !books.length && source === 'tx') {
      showToast('QQ 搜索暂时受限，请稍后再试', 'info')
    }
  } catch (e) {
    if (isAbortedError(e)) return
    if (seq !== searchSeq) return
    // 切平台失败时保留上一平台列表，避免整页被清空成「暂无搜索结果」
    if (!prevSongList.length) {
      searchState.results = []
      searchState.songBookResults = []
      searchState.totalPages = 1
    }
    showToast(e.message || '搜索失败，请稍后重试', 'error')
  } finally {
    if (songSearchAbort === controller) songSearchAbort = null
    if (seq === searchSeq) searchState.loading = false
  }
}

async function doAlbumSearch() {
  if (!searchState.keyword.trim() || !searchState.activeSource) return

  cancelAlbumSearch()
  const controller = new AbortController()
  albumSearchAbort = controller
  const seq = ++searchSeq
  const source = searchState.activeSource
  const keyword = searchState.keyword.trim()
  const page = searchState.page

  searchState.albumLoading = true
  searchState.searched = true
  searchState.viewMode = 'list'
  searchState.albumInfo = null
  searchState.results = []
  closeMenus()
  const prevAlbumList = searchState.albumResults
  try {
    const res = await api.search.searchAlbums(keyword, source, page, { signal: controller.signal })
    if (seq !== searchSeq || source !== searchState.activeSource) return
    const data = res.data
    const list = data?.list || []
    const totalPages = resolveRemoteTotalPages(page, list, data?.allPage || data?.totalPage || 1, prevAlbumList)
    if (page > 1 && totalPages < page) {
      searchState.totalPages = totalPages
      showToast('没有更多结果了', 'info')
      return
    }
    searchState.albumResults = list
    searchState.totalPages = totalPages
  } catch (e) {
    if (isAbortedError(e)) return
    if (seq !== searchSeq) return
    searchState.albumResults = []
    searchState.totalPages = 1
    showToast(e.message, 'error')
  } finally {
    if (albumSearchAbort === controller) albumSearchAbort = null
    if (seq === searchSeq) searchState.albumLoading = false
  }
}

async function openAlbum(item) {
  const albumId = String(item?.id || item?.albumId || '').trim()
  if (!albumId) return

  cancelAlbumOpen()
  const controller = new AbortController()
  albumOpenAbort = controller
  const seq = ++searchSeq
  const source = item.source || searchState.activeSource
  if (source) searchState.activeSource = source
  if (!source) {
    showToast('缺少音乐平台，无法打开专辑', 'error')
    return
  }

  searchState.albumLoading = true
  searchState.detailKind = 'album'
  searchState.searchMode = 'album'
  searchState.viewMode = 'album-detail'
  searchState.albumInfo = {
    id: albumId,
    albumId,
    name: item.name || '',
    img: item.img || item.cover || item.picUrl || '',
    author: item.artist || item.author || '',
    artist: item.artist || item.author || '',
    source,
    count: Number(item.count || 0) || 0,
  }
  searchState.results = []
  clearSelection()
  closeMenus()
  resetAlbumTrackPage()
  try {
    const res = await api.search.fetchAlbum(source, albumId, { signal: controller.signal })
    if (seq !== searchSeq) return
    const data = res?.data || res || {}
    const info = data?.info || {}
    const rawList = data?.list || data?.songs || []
    const list = rawList.map((t) => cleanTrackItem({ ...t, source: t.source || source }))
    searchState.albumInfo = {
      ...info,
      id: info.id || albumId,
      albumId: info.albumId || item.albumId || albumId,
      name: info.name || item.name || '',
      img: info.img || item.img || item.cover || item.picUrl || '',
      author: info.author || info.artist || item.artist || item.author || '',
      artist: info.artist || info.author || item.artist || item.author || '',
      publishTime: info.publishTime || item.publishTime || '',
      desc: info.desc || item.desc || '',
      source,
      count: Number(info.count || item.count || list.length || 0) || 0,
    }
    searchState.results = list
    searchState.viewMode = 'album-detail'
    searchState.searchMode = 'album'
    resetAlbumTrackPage()
    if (!list.length) showToast('该专辑暂无歌曲', 'info')
  } catch (e) {
    if (isAbortedError(e)) return
    if (seq !== searchSeq) return
    searchState.detailKind = ''
    showToast(e.message, 'error')
  } finally {
    if (albumOpenAbort === controller) albumOpenAbort = null
    if (seq === searchSeq) searchState.albumLoading = false
  }
}

const albumFavorited = computed(() => (
  searchState.viewMode === 'album-detail'
  && searchState.detailKind !== 'book'
  && searchState.albumInfo
  && isFavoriteAlbum(searchState.albumInfo)
))

function onToggleAlbumFavorite() {
  if (!searchState.albumInfo || searchState.detailKind === 'book') return
  const info = searchState.albumInfo
  const added = toggleFavoriteAlbum({
    ...info,
    id: info.albumId || info.id,
    albumId: info.albumId || info.id,
    artist: info.artist || info.author,
    cover: info.img || info.cover || info.picUrl,
    trackCount: info.count || searchState.results.length,
    source: info.source || searchState.activeSource,
  })
  showToast(added ? '已收藏专辑' : '已取消收藏专辑', added ? 'success' : 'info')
}

async function doArtistSearch() {
  if (!searchState.keyword.trim() || !searchState.activeSource) return

  cancelArtistSearch()
  const controller = new AbortController()
  artistSearchAbort = controller
  const seq = ++searchSeq
  const source = searchState.activeSource
  const keyword = searchState.keyword.trim()
  const page = searchState.page

  searchState.artistLoading = true
  searchState.searched = true
  searchState.viewMode = 'list'
  searchState.artistInfo = null
  searchState.results = []
  closeMenus()
  const prevArtistList = searchState.artistResults
  try {
    const res = await api.search.searchArtists(keyword, source, page, { signal: controller.signal })
    if (seq !== searchSeq || source !== searchState.activeSource) return
    const data = res.data
    const list = data?.list || []
    const totalPages = resolveRemoteTotalPages(page, list, data?.allPage || data?.totalPage || 1, prevArtistList)
    if (page > 1 && totalPages < page) {
      searchState.totalPages = totalPages
      showToast('没有更多结果了', 'info')
      return
    }
    searchState.artistResults = list
    searchState.totalPages = totalPages
  } catch (e) {
    if (isAbortedError(e)) return
    if (seq !== searchSeq) return
    searchState.artistResults = []
    searchState.totalPages = 1
    showToast(e.message, 'error')
  } finally {
    if (artistSearchAbort === controller) artistSearchAbort = null
    if (seq === searchSeq) searchState.artistLoading = false
  }
}

async function openArtist(item) {
  const artistId = String(item?.id || '').trim()
  if (!artistId) return

  cancelArtistOpen()
  const controller = new AbortController()
  artistOpenAbort = controller
  const seq = ++searchSeq
  const source = item.source || searchState.activeSource
  if (source) searchState.activeSource = source
  if (!source) {
    showToast('缺少音乐平台，无法打开歌手', 'error')
    return
  }

  searchState.artistLoading = true
  searchState.searchMode = 'artist'
  searchState.viewMode = 'artist-detail'
  artistDescExpanded.value = false
  searchState.artistInfo = {
    id: artistId,
    name: item.name || '',
    img: item.img || item.cover || item.picUrl || '',
    desc: item.desc || '',
    albumCount: Number(item.albumCount || 0) || 0,
    songCount: Number(item.songCount || 0) || 0,
    source,
  }
  searchState.results = []
  clearSelection()
  closeMenus()
  resetAlbumTrackPage()
  try {
    const res = await api.search.fetchArtist(source, artistId, { signal: controller.signal })
    if (seq !== searchSeq) return
    const data = res?.data || res || {}
    const info = data?.info || {}
    const rawList = data?.list || data?.songs || []
    const list = rawList.map((t) => cleanTrackItem({ ...t, source: t.source || source }))
    searchState.artistInfo = {
      ...info,
      id: info.id || artistId,
      name: info.name || item.name || '',
      img: info.img || item.img || item.cover || item.picUrl || '',
      desc: info.desc || item.desc || '',
      albumCount: Number(info.albumCount || item.albumCount || 0) || 0,
      songCount: Number(info.songCount || item.songCount || list.length || 0) || 0,
      source,
    }
    searchState.results = list
    searchState.viewMode = 'artist-detail'
    searchState.searchMode = 'artist'
    resetAlbumTrackPage()
    if (!list.length) showToast('该歌手暂无歌曲', 'info')
  } catch (e) {
    if (isAbortedError(e)) return
    if (seq !== searchSeq) return
    showToast(e.message, 'error')
  } finally {
    if (artistOpenAbort === controller) artistOpenAbort = null
    if (seq === searchSeq) searchState.artistLoading = false
  }
}

const artistFavorited = computed(() => (
  searchState.viewMode === 'artist-detail'
  && searchState.artistInfo
  && isFavoriteArtist(searchState.artistInfo)
))

function onToggleArtistFavorite() {
  if (!searchState.artistInfo) return
  const info = searchState.artistInfo
  const added = toggleFavoriteArtist({
    ...info,
    id: info.id,
    artistId: info.id,
    name: info.name,
    cover: info.img || info.cover || info.picUrl,
    trackCount: info.songCount || searchState.results.length,
    albumCount: info.albumCount || 0,
    source: info.source || searchState.activeSource,
  })
  showToast(added ? '已收藏歌手' : '已取消收藏歌手', added ? 'success' : 'info')
}

function backToArtistList() {
  searchState.viewMode = 'list'
  searchState.artistInfo = null
  searchState.results = []
  resetAlbumTrackPage()
  clearSelection()
  closeMenus()
}

let openingPendingArtist = false

async function consumePendingOpenArtist() {
  if (openingPendingArtist) return
  const pending = pendingOpenArtist.value
  if (!pending?.id) return
  openingPendingArtist = true
  try {
    pendingOpenArtist.value = null
    await loadSearchSources(api).catch(() => {})
    await openArtist(pending)
  } finally {
    openingPendingArtist = false
  }
}

let openingPendingAlbum = false

async function consumePendingOpenAlbum() {
  if (openingPendingAlbum) return
  const pending = pendingOpenAlbum.value
  const queryAlbumId = String(route.query.openAlbum || '').trim()
  if (!pending?.id && !queryAlbumId) return
  openingPendingAlbum = true
  try {
    let item = pending
    if (item?.id) {
      pendingOpenAlbum.value = null
    } else {
      item = {
        id: queryAlbumId,
        albumId: queryAlbumId,
        source: String(route.query.source || searchState.activeSource || '').trim(),
        name: String(route.query.name || '').trim(),
        img: String(route.query.img || '').trim(),
        artist: String(route.query.artist || '').trim(),
      }
      const nextQuery = { ...route.query }
      delete nextQuery.openAlbum
      delete nextQuery.source
      delete nextQuery.name
      delete nextQuery.img
      delete nextQuery.artist
      router.replace({ path: '/search', query: nextQuery })
    }
    await loadSearchSources(api).catch(() => {})
    await openAlbum(item)
  } finally {
    openingPendingAlbum = false
  }
}

/** 听书整书：拉章节列表，进与专辑相同的详情页 */
async function openBook(item) {
  const bookId = getAudiobookAlbumId(item) || String(item?.id || '')
  if (!bookId) return

  cancelAlbumOpen()
  const controller = new AbortController()
  albumOpenAbort = controller
  const seq = ++searchSeq
  const source = item.source || searchState.activeSource

  searchState.savedSongResults = [...searchState.results]
  searchState.albumLoading = true
  searchState.detailKind = 'book'
  clearSelection()
  closeMenus()
  try {
    const res = await api.search.fetchAlbum(source, bookId, { signal: controller.signal })
    if (seq !== searchSeq) return
    const data = res.data
    searchState.albumInfo = {
      ...(data?.info || {}),
      name: data?.info?.name || item.name,
      img: data?.info?.img || item.img || item.picUrl,
      author: data?.info?.author || item.singer || item.artist || '',
      desc: data?.info?.desc || '',
      id: bookId,
    }
    const chapters = (data?.list || []).map(cleanTrackItem)
    searchState.results = chapters
    searchState.viewMode = 'album-detail'
    resetAlbumTrackPage()
    if (!chapters.length) {
      showToast('该书暂无章节', 'info')
    }
  } catch (e) {
    if (isAbortedError(e)) return
    if (seq !== searchSeq) return
    searchState.detailKind = ''
    searchState.results = searchState.savedSongResults || []
    searchState.savedSongResults = []
    showToast(e.message || '打开书籍失败', 'error')
  } finally {
    if (albumOpenAbort === controller) albumOpenAbort = null
    if (seq === searchSeq) searchState.albumLoading = false
  }
}

function backToAlbumList() {
  const wasBook = searchState.detailKind === 'book'
  searchState.viewMode = 'list'
  searchState.albumInfo = null
  searchState.detailKind = ''
  if (wasBook) {
    searchState.results = searchState.savedSongResults || []
    searchState.savedSongResults = []
  } else {
    searchState.results = []
  }
  clearSelection()
  closeMenus()
}

async function doPlaylistSearch() {
  if (!searchState.keyword.trim() || !searchState.activeSource) return

  cancelPlaylistSearch()
  const controller = new AbortController()
  playlistSearchAbort = controller
  const seq = ++searchSeq
  const source = searchState.activeSource
  const keyword = searchState.keyword.trim()
  const page = searchState.page

  searchState.playlistLoading = true
  searchState.searched = true
  searchState.viewMode = 'list'
  searchState.playlistInfo = null
  searchState.playlistImportId = ''
  searchState.playlistTotal = 0
  searchState.results = []
  closeMenus()
  const prevPlaylistList = searchState.playlistResults
  try {
    const res = await api.search.searchPlaylists(keyword, source, page, { signal: controller.signal })
    if (seq !== searchSeq || source !== searchState.activeSource) return
    const data = res.data
    const list = data?.list || []
    const totalPages = resolveRemoteTotalPages(page, list, data?.allPage || data?.totalPage || 1, prevPlaylistList)
    if (page > 1 && totalPages < page) {
      searchState.totalPages = totalPages
      showToast('没有更多结果了', 'info')
      return
    }
    searchState.playlistResults = list
    searchState.totalPages = totalPages
  } catch (e) {
    if (isAbortedError(e)) return
    if (seq !== searchSeq) return
    searchState.playlistResults = []
    searchState.totalPages = 1
    showToast(e.message, 'error')
  } finally {
    if (playlistSearchAbort === controller) playlistSearchAbort = null
    if (seq === searchSeq) searchState.playlistLoading = false
  }
}

async function openPlaylist(item) {
  if (!item?.id) return

  cancelPlaylistOpen()
  const controller = new AbortController()
  playlistOpenAbort = controller
  const seq = ++searchSeq
  const source = item.source || searchState.activeSource
  const input = String(item.id)

  searchState.playlistLoading = true
  searchState.playlistLoadingMore = false
  searchState.viewMode = 'playlist-detail'
  searchState.playlistImportId = input
  searchState.results = []
  searchState.playlistInfo = {
    name: item.name,
    img: item.img,
    author: item.author,
    play_count: item.play_count,
    desc: item.desc,
  }
  searchState.playlistTotal = item.total || 0
  clearSelection()
  closeMenus()
  try {
    const partialRes = await api.playlist.fetch(input, source, { partial: true, signal: controller.signal })
    if (seq !== searchSeq) return
    const partialData = partialRes.data
    searchState.results = (partialData.list || []).map(cleanTrackItem)
    searchState.playlistInfo = partialData.info || searchState.playlistInfo
    searchState.playlistTotal = partialData.total || searchState.results.length
    searchState.playlistLoading = false
    resetAlbumTrackPage()

    if (partialData.hasMore) {
      searchState.playlistLoadingMore = true
      try {
        const fullRes = await api.playlist.fetch(input, source, { signal: controller.signal })
        if (seq !== searchSeq) return
        const fullData = fullRes.data
        searchState.results = (fullData.list || []).map(cleanTrackItem)
        searchState.playlistInfo = fullData.info || searchState.playlistInfo
        searchState.playlistTotal = fullData.total || searchState.results.length
        resetAlbumTrackPage()
      } catch (e) {
        if (!isAbortedError(e)) showToast(e.message || '剩余歌曲加载失败', 'error')
      } finally {
        if (seq === searchSeq) searchState.playlistLoadingMore = false
      }
    }

    if (!searchState.results.length) {
      showToast('歌单为空或解析失败', 'error')
    }
  } catch (e) {
    if (isAbortedError(e)) return
    if (seq !== searchSeq) return
    searchState.results = []
    showToast(e.message, 'error')
  } finally {
    if (playlistOpenAbort === controller) playlistOpenAbort = null
    if (seq === searchSeq) {
      searchState.playlistLoading = false
      searchState.playlistLoadingMore = false
    }
  }
}

function backToPlaylistList() {
  cancelPlaylistOpen()
  searchState.viewMode = 'list'
  searchState.playlistInfo = null
  searchState.playlistImportId = ''
  searchState.playlistTotal = 0
  searchState.results = []
  clearSelection()
  closeMenus()
}

async function importCurrentPlaylistToLibrary() {
  if (searchState.viewMode !== 'playlist-detail') return
  if (searchState.playlistLoading || searchState.playlistLoadingMore) {
    showToast('歌单仍在加载，请稍后再导入', 'info')
    return
  }
  if (!searchState.results.length) {
    showToast('歌单为空，无法导入', 'info')
    return
  }
  if (importingPlaylist.value || importConfirm.value) return

  const info = searchState.playlistInfo || {}
  const name = cleanText(info.name) || '导入的歌单'
  importConfirm.value = {
    name,
    info,
    cover: info.img || '',
    message: `将「${name}」共 ${searchState.results.length} 首导入到音乐库歌单？`,
    hint: '导入后可在「音乐库 → 歌单」中查看，并支持同步本地 / 网络更新。',
  }
}

function closeImportConfirm() {
  if (importingPlaylist.value) return
  importConfirm.value = null
}

async function confirmImportPlaylist() {
  const pending = importConfirm.value
  if (!pending || importingPlaylist.value) return

  importingPlaylist.value = true
  try {
    const result = importPlaylistFromLoaded({
      name: pending.name,
      source: searchState.activeSource,
      url: searchState.playlistImportId || '',
      tracks: searchState.results,
      info: pending.info,
    })
    importConfirm.value = null
    const localText = result.localMatched
      ? `（已匹配本地 ${result.localMatched} 首）`
      : ''
    showToast(`已导入「${result.playlist?.name || pending.name}」${result.total} 首${localText}`, 'success')
    if (result.playlist?.id) {
      router.push({ path: '/library/playlists', query: { id: result.playlist.id } })
    }
  } catch (e) {
    showToast(e.message || '导入失败', 'error')
  } finally {
    importingPlaylist.value = false
  }
}

async function downloadOne(item, quality) {
  closeMenus()
  if (!(await assertActiveSourceForDownload())) return
  try {
    const album = searchState.viewMode === 'album-detail' ? searchState.albumInfo : null
    await api.download.add([buildDownloadTask(item, searchState.activeSource, quality, album ? {
      album: album.name,
      albumArtist: album.author,
      year: album.publishTime || album.year,
      genre: album.genre,
      comment: album.desc || album.comment || '',
      publishTime: album.publishTime,
    } : {})])
    showToast(`已添加下载: ${item.name} (${getQualityLabel(quality, item.types)})`, 'success')
  } catch (e) {
    showToast(e.message, 'error')
  }
}

async function downloadSelected(quality) {
  const entries = getSelectedEntries()
  if (!entries.length) return
  closeMenus()
  await startBatchDownload(entries, quality)
}

async function handleBatchConfirm(payload) {
  await confirmBatchDialog(payload)
}

function addToPlaylist(item) {
  const res = addToPickingPlaylist(item, searchState.activeSource)
  if (res.ok) showToast(`已加入歌单：${playlistPickTarget.value?.name || ''}`, 'success')
  else if (res.duplicate) showToast('该歌曲已在歌单中', 'info')
  else showToast('请先打开歌单并点击添加歌曲', 'info')
}

function addSelectedToPlaylist() {
  const items = selectedItems.value
  if (!items.length) {
    showToast('请先勾选要加入的歌曲', 'info')
    return
  }
  if (playlistPickTarget.value) {
    const res = addTracksToPickingPlaylist(items, searchState.activeSource)
    onBatchPlaylistAdded(res)
    return
  }
  pickPlaylistTracks.value = items.map((item) => ({
    ...cleanTrackItem(item),
    source: item.source || searchState.activeSource,
  }))
}

function onBatchPlaylistAdded({ playlist, duplicate, added }) {
  pickPlaylistTracks.value = null
  if (!added) {
    showToast(duplicate ? '所选歌曲已在歌单中' : (playlistPickTarget.value ? '未能加入歌单' : '请先打开歌单并点击添加歌曲'), 'info')
    return
  }
  const name = playlist?.name || playlistPickTarget.value?.name || ''
  showToast(added === 1 ? `已加入歌单：${name}` : `已加入歌单「${name}」${added} 首`, 'success')
}

function showToast(text, type = 'info') {
  toast.value = { text, type }
  setTimeout(() => { toast.value = null }, 3000)
}
</script>

<style scoped>
.search-page {
  width: 100%;
  max-width: none;
}

.pick-hint {
  margin-bottom: 16px;
  padding: 12px 16px;
  font-size: 13px;
  color: var(--text-secondary);
  background: rgba(99, 102, 241, 0.1);
  border: 1px solid rgba(99, 102, 241, 0.25);
}
.playlist-add-btn {
  margin-right: 6px;
  white-space: nowrap;
}

.search-header { padding: 20px 20px 18px; margin-bottom: 16px; overflow: visible; }

.search-row {
  display: flex;
  align-items: center;
  gap: 10px;
  margin: 0 0 16px;
}
.search-bar {
  flex: 1;
  min-width: 0;
}
.search-btn {
  flex-shrink: 0;
  height: 44px;
  border-radius: var(--radius-pill);
  padding: 0 20px;
  white-space: nowrap;
}

.source-tabs {
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
}
.mode-tabs {
  display: flex;
  gap: 6px;
  margin-bottom: 12px;
}
.mode-tab {
  padding: 5px 14px;
  border-radius: var(--radius-pill);
  background: transparent;
  color: var(--text-secondary);
  font-size: 13px;
  border: 1px solid var(--border);
}
.mode-tab:hover { background: var(--bg-hover); color: var(--text); }
.mode-tab.active {
  color: var(--accent);
  border-color: var(--accent);
  background: var(--accent-muted);
}

.album-detail-toolbar {
  margin-bottom: 12px;
}

.album-info {
  display: flex;
  gap: 20px;
  padding: 20px;
  margin-bottom: 16px;
  align-items: flex-start;
}
.album-cover-wrap {
  flex-shrink: 0;
  width: 140px;
  height: 140px;
  border-radius: var(--radius);
  overflow: hidden;
}
.artist-avatar-wrap {
  border-radius: 50%;
}
.album-meta { min-width: 0; flex: 1; }
.album-name {
  margin: 0 0 10px;
  font-size: 22px;
  line-height: 1.3;
}
.album-tags {
  display: flex;
  flex-wrap: wrap;
  gap: 10px 16px;
  font-size: 13px;
  color: var(--text-secondary);
  margin-bottom: 10px;
}
.album-desc {
  margin: 0;
  font-size: 13px;
  color: var(--text-muted);
  line-height: 1.6;
  display: -webkit-box;
  -webkit-line-clamp: 3;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
.album-desc.artist-desc {
  white-space: pre-wrap;
  color: var(--text-secondary);
}
.album-desc.artist-desc.expanded {
  display: block;
  -webkit-line-clamp: unset;
  overflow: visible;
}
.artist-desc-toggle {
  margin-top: 6px;
  padding: 2px 8px;
  font-size: 12px;
}
.artist-card-desc {
  margin: 6px 0 0;
  font-size: 12px;
  line-height: 1.45;
  color: var(--text-muted);
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
.album-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 12px;
}

.playlist-load-bar {
  padding: 12px 16px;
  margin-bottom: 12px;
}
.playlist-load-meta {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 8px;
  font-size: 13px;
  color: var(--text-secondary);
}
.playlist-load-percent {
  flex-shrink: 0;
  font-variant-numeric: tabular-nums;
  color: var(--accent);
  font-weight: 600;
}
.playlist-load-track {
  height: 6px;
  border-radius: var(--radius-pill);
  background: var(--bg-input);
  overflow: hidden;
  border: 1px solid var(--border-light);
}
.playlist-load-track.indeterminate .playlist-load-fill {
  width: 35% !important;
  animation: playlist-load-indeterminate 1.2s ease-in-out infinite;
}
.playlist-load-fill {
  height: 100%;
  border-radius: inherit;
  background: var(--lemon-gradient, linear-gradient(90deg, var(--accent), #f59e0b));
  transition: width 0.35s ease;
}
@keyframes playlist-load-indeterminate {
  0% { transform: translateX(-120%); }
  100% { transform: translateX(320%); }
}

.album-results { padding: 16px; margin-bottom: 16px; }
.album-loading {
  text-align: center;
  padding: 40px 0;
  color: var(--text-muted);
  font-size: 14px;
}
.album-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(220px, 1fr));
  gap: 14px 18px;
}
.album-card {
  display: flex;
  gap: 12px;
  align-items: flex-start;
  padding: 10px;
  border-radius: var(--radius);
  border: 1px solid var(--border-light);
  background: var(--bg-elevated);
  text-align: left;
  transition: background 0.15s, border-color 0.15s;
}
.album-card:hover {
  background: var(--bg-hover);
  border-color: var(--accent);
}
.album-card-cover-wrap {
  position: relative;
  flex-shrink: 0;
  width: 72px;
  height: 72px;
  border-radius: 8px;
  overflow: hidden;
}
.artist-card-cover {
  border-radius: 50%;
}
.album-card-badge {
  position: absolute;
  left: 4px;
  bottom: 4px;
  z-index: 1;
  padding: 1px 6px;
  border-radius: 999px;
  font-size: 10px;
  font-weight: 600;
  color: #fff;
  background: color-mix(in srgb, var(--accent, #3d8bfd) 88%, #000);
  pointer-events: none;
}
.book-grid-toolbar {
  margin-bottom: 10px;
}
.album-card-meta { min-width: 0; flex: 1; }
.album-card-name {
  font-size: 14px;
  font-weight: 600;
  line-height: 1.35;
  overflow: hidden;
  text-overflow: ellipsis;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
}
.album-card-artist {
  margin-top: 4px;
  font-size: 12px;
  color: var(--text-secondary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.album-card-stats {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 6px;
  font-size: 11px;
  color: var(--text-muted);
}

.tab {
  padding: 5px 14px;
  border-radius: var(--radius-pill);
  background: transparent;
  color: var(--text-secondary);
  font-size: 13px;
  border: 1px solid var(--border);
}
.tab:hover { background: var(--bg-hover); color: var(--text); }
.tab.active { color: #fff; }

.results { overflow: visible; }
.paced-job-wrap { margin: 12px 16px; }

.result-list-body.is-virtual {
  max-height: min(70vh, 720px);
  overflow-y: auto;
  /* 滚到顶/底后继续滚轮应带动外层页面，勿 contain 截断链式滚动 */
  overscroll-behavior-y: auto;
}

.result-list-spacer {
  min-height: 0;
}

.results-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 14px 16px 12px;
  border-bottom: 1px solid var(--border-light);
  background: var(--bg-elevated);
  flex-wrap: wrap;
  gap: 8px;
}
.results-count { font-size: 13px; color: var(--text-muted); }
.mobile-select-all {
  display: none;
  align-items: center;
  gap: 8px;
  font-size: 13px;
  color: var(--text-secondary);
  cursor: pointer;
  user-select: none;
}
.mobile-select-all input {
  width: 16px;
  height: 16px;
  accent-color: var(--accent);
  cursor: pointer;
}
.results-actions { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
.batch-dl-wrap { display: inline-block; }

/* 仅表头；曲目行样式在 TrackResultRow（父级 .result-row 会穿透到子根节点并覆盖移动端 grid） */
.result-header {
  display: grid;
  grid-template-columns: 36px 48px minmax(180px, 2.2fr) minmax(120px, 1fr) minmax(120px, 1fr) 64px 44px 44px 44px;
  align-items: center;
  padding: 10px 16px;
  gap: 10px;
  color: var(--text-muted);
  font-size: 12px;
  border-bottom: 1px solid var(--border-light);
  background: var(--bg-elevated);
}
.result-header.show-cast {
  grid-template-columns: 36px 48px minmax(180px, 2.2fr) minmax(120px, 1fr) minmax(120px, 1fr) 64px 44px 44px 44px 44px;
}

.col-check {
  display: flex;
  align-items: center;
  justify-content: center;
}
.col-check input {
  width: 16px;
  height: 16px;
  accent-color: var(--accent);
  cursor: pointer;
}

.col-name, .col-singer, .col-album {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.col-name { font-weight: 500; }
.col-singer, .col-album { color: var(--text-secondary); }
.col-duration { color: var(--text-muted); text-align: center; }
.col-index { color: var(--text-muted); text-align: center; }
.col-play { text-align: center; }
.col-queue { text-align: center; }
.col-cast { text-align: center; }
.col-action { text-align: center; position: relative; overflow: visible; }

.queue-add-btn {
  width: 32px;
  height: 32px;
  border-radius: var(--radius);
  background: transparent;
  color: var(--text-muted);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 0;
  transition: all 0.2s;
  border: 1px solid var(--border);
}
.queue-add-btn:hover { color: var(--accent); border-color: var(--accent); background: var(--accent-muted); }
.queue-add-btn.added { color: var(--success); border-color: var(--success); background: rgba(52, 199, 89, 0.1); cursor: default; }

.play-btn {
  width: 32px;
  height: 32px;
  border-radius: 50%;
  background: transparent;
  color: var(--text-muted);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 0;
  transition: all 0.2s;
  border: 1px solid var(--border);
}
.play-btn:hover { color: var(--accent); border-color: var(--accent); background: var(--accent-muted); }

.dl-btn {
  width: 32px;
  height: 32px;
  border-radius: var(--radius);
  background: transparent;
  color: var(--text-muted);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 0;
  transition: all 0.2s;
  border: 1px solid var(--border);
}
.dl-btn:hover { color: var(--success); border-color: var(--success); background: rgba(52, 199, 89, 0.12); }

.dl-wrap { position: relative; display: inline-block; }
.quality-menu {
  min-width: 160px;
  max-height: min(280px, 50vh);
  overflow-y: auto;
  background: var(--bg-elevated);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  box-shadow: var(--shadow);
}
.quality-menu-title {
  padding: 8px 12px;
  font-size: 11px;
  color: var(--text-muted);
  border-bottom: 1px solid var(--border-light);
}
.quality-option {
  display: block;
  width: 100%;
  padding: 8px 12px;
  text-align: left;
  background: transparent;
  color: var(--text);
  font-size: 13px;
  border: none;
  border-radius: 0;
}
.quality-option:hover { background: var(--bg-hover); color: var(--accent); }
.quality-empty { padding: 10px 12px; font-size: 13px; color: var(--text-muted); }

.spin { animation: spin 1s linear infinite; }
@keyframes spin { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }

.pagination {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 12px;
  padding: 16px;
  border-top: 1px solid var(--border-light);
}
.page-info { font-size: 13px; color: var(--text-muted); }

.empty { text-align: center; padding: 60px 0; color: var(--text-muted); font-size: 14px; }

.toast {
  position: fixed;
  bottom: 80px;
  right: 24px;
  padding: 10px 20px;
  border-radius: var(--radius);
  font-size: 14px;
  z-index: 1000;
  animation: fadeIn 0.2s;
  box-shadow: var(--shadow);
}
.toast.success { background: var(--success); color: #fff; }
.toast.error { background: var(--error); color: #fff; }
.toast.info { background: var(--bg-card); border: 1px solid var(--border); }

@keyframes fadeIn { from { opacity: 0; transform: translateY(10px); } to { opacity: 1; transform: translateY(0); } }

@media (max-width: 768px) {
  .search-header { padding: 12px; }
  .album-info {
    flex-direction: column;
    align-items: center;
    text-align: center;
    padding: 16px;
  }
  .album-tags { justify-content: center; }
  .album-grid { grid-template-columns: 1fr; }
  .search-row {
    gap: 8px;
    margin-bottom: 12px;
  }
  .search-bar {
    padding: 0 12px;
  }
  .search-bar :deep(input) {
    font-size: 16px;
  }
  .search-btn {
    height: 44px;
    width: auto;
    min-width: 72px;
    padding: 0 14px;
  }

  .result-header { display: none; }
  /* 曲目行移动端布局见 TrackResultRow.vue（scoped 无法从此穿透） */

  .results-toolbar { flex-wrap: wrap; gap: 8px; }
  .mobile-select-all { display: inline-flex; }
  .results-actions {
    width: 100%;
    display: flex;
    gap: 8px;
  }
  .results-actions .btn-sm { flex: 1; }
  .batch-dl-wrap { flex: 1 1 100%; }
  .batch-dl-wrap .btn-sm { width: 100%; }

  .toast {
    left: 12px;
    right: 12px;
    bottom: calc(var(--player-height) + var(--mobile-nav-height) + 16px);
  }
}
</style>
