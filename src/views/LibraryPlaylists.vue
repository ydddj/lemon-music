<template>
  <div class="library-playlists-page">
    <div class="page-header-row">
      <button class="btn-ghost btn-sm" @click="$router.back()">← 返回</button>
      <div class="page-title">全部歌单</div>
      <button
        v-if="showPlaylistMoreBtn && !manageMode && !selectedCard"
        type="button"
        class="btn-ghost btn-sm"
        @click="showAllPlaylistCards = !showAllPlaylistCards"
      >
        {{ showAllPlaylistCards ? '收起' : '更多' }}
      </button>
      <button
        v-if="customCards.length"
        type="button"
        class="btn-ghost btn-sm"
        @click="toggleManageMode"
      >{{ manageMode ? '完成' : '管理' }}</button>
      <button v-if="!manageMode" class="btn-primary btn-sm" @click="openCreate">创建歌单</button>
    </div>

    <div v-if="manageMode" class="manage-bar card">
      <div class="manage-bar-meta">
        已选 {{ manageSelectedCount }} / {{ customCards.length }}
        <span v-if="emptyCustomCount" class="manage-hint">空歌单 {{ emptyCustomCount }}</span>
        <span v-if="importedCustomCount" class="manage-hint">导入 {{ importedCustomCount }}</span>
      </div>
      <div class="manage-bar-actions">
        <button type="button" class="btn-ghost btn-sm" @click="toggleSelectAllCustom">
          {{ allCustomSelected ? '取消全选' : '全选' }}
        </button>
        <button
          type="button"
          class="btn-ghost btn-sm"
          :disabled="!emptyCustomCount"
          @click="openBatchDelete('empty')"
        >清理空歌单</button>
        <button
          type="button"
          class="btn-ghost btn-sm"
          :disabled="!importedCustomCount"
          @click="openBatchDelete('imported')"
        >清理导入歌单</button>
        <button
          type="button"
          class="btn-danger btn-sm"
          :disabled="!manageSelectedCount"
          @click="openBatchDelete('selected')"
        >删除所选</button>
      </div>
    </div>

    <!-- 进入单个歌单详情后隐藏顶部歌单横条（桌面 / 手机一致）；管理模式仍展示以便勾选 -->
    <div
      v-show="manageMode || !selectedCard"
      ref="playlistScrollEl"
      class="playlist-scroll"
      :class="{ 'is-manage': manageMode }"
    >
      <div ref="playlistGridEl" class="playlist-grid">
        <button
          v-for="card in gridCards"
          :key="card.id"
          class="playlist-card-btn"
          :class="{
            active: !manageMode && selectedId === card.id,
            'is-manageable': manageMode && isCustomPlaylist(card.id),
            'is-checked': manageMode && manageSelectedIds.has(card.id),
            'is-locked': manageMode && !isCustomPlaylist(card.id),
          }"
          :data-playlist-id="card.id"
          @click="onPlaylistCardClick(card)"
        >
          <span
            v-if="manageMode && isCustomPlaylist(card.id)"
            class="playlist-check"
            :class="{ checked: manageSelectedIds.has(card.id) }"
            aria-hidden="true"
          />
          <PlaylistCover
            size="compact"
            :cover-style="card.coverStyle"
            :cover-url="card.coverUrl"
            :cover-urls="card.coverUrls"
            :gradient="card.gradient"
            :icon="card.icon"
            :name="card.name"
            :count="card.count"
            :show-meta="true"
          />
        </button>
      </div>
    </div>

    <section
      v-if="selectedCard"
      class="detail card"
      :class="{
        'is-play-rank': isPlayRankSelected,
        'is-history-detail': isRecentSelected || isPlayRankSelected,
      }"
    >
      <div class="detail-hero" :class="{ 'is-narrow-hero': isNarrow }">
        <PlaylistCover
          class="detail-cover"
          :size="isNarrow ? 'sm' : 'lg'"
          :show-meta="false"
          :cover-style="selectedCard.coverStyle"
          :cover-url="selectedCard.coverUrl"
          :cover-urls="selectedCard.coverUrls"
          :gradient="selectedCard.gradient"
          :icon="selectedCard.icon"
          :name="selectedCard.name"
          :count="selectedCard.count"
        />
        <div class="detail-info">
          <div class="detail-info-main">
            <h2>{{ selectedCard.name }}</h2>
            <p class="detail-meta">
              <template v-if="isFavoritesSelected">
                {{ selectedCard.count }} 首 · {{ favoriteAlbums.length }} 张专辑 · {{ favoriteArtists.length }} 位歌手
              </template>
              <template v-else-if="isPlayRankSelected">
                <template v-if="playRankTypeTab === 'songs'">{{ playRankSongTracks.length }} 首 · 按播放次数</template>
                <template v-else-if="playRankTypeTab === 'albums'">{{ playRankAlbums.length }} 张专辑</template>
                <template v-else>{{ playRankArtists.length }} 位歌手</template>
              </template>
              <template v-else-if="isRecentSelected">
                <template v-if="recentTypeTab === 'songs'">{{ detailTracks.length }} 首</template>
                <template v-else-if="recentTypeTab === 'albums'">{{ recentAlbums.length }} 张专辑</template>
                <template v-else>{{ recentArtists.length }} 位歌手</template>
              </template>
              <template v-else>
                {{ selectedCard.count }} 首
                <template v-if="canEditSelected && isImportedSelected">
                  · 本地 {{ trackOrigins.local }} / 网络 {{ trackOrigins.online }}
                  <template v-if="lastRemoteSyncLabel"> · {{ lastRemoteSyncLabel }}</template>
                </template>
                <template v-else-if="onlineTrackCount">
                  · 可下载 {{ onlineTrackCount }} 首
                </template>
              </template>
            </p>
            <div v-if="isPlayRankSelected" class="rank-tabs" role="tablist" aria-label="最多播放范围">
              <button
                type="button"
                class="rank-tab"
                role="tab"
                :class="{ active: playRankRange === 'week' }"
                :aria-selected="playRankRange === 'week'"
                @click="playRankRange = 'week'"
              >最近一周</button>
              <button
                type="button"
                class="rank-tab"
                role="tab"
                :class="{ active: playRankRange === 'all' }"
                :aria-selected="playRankRange === 'all'"
                @click="playRankRange = 'all'"
              >所有时间</button>
            </div>
            <p v-if="showDetailSongActions && detailTracks.length && !onlineTrackCount" class="detail-dl-hint">
              当前歌单歌曲均已在本地，无需下载；含「网络」标记的歌曲才会显示「下载歌单」。
            </p>
            <!-- 手机：播放放标题区；大屏播放挪到全选行右侧 -->
            <button
              v-if="isNarrow && showDetailSongActions"
              class="btn-primary btn-sm detail-action-play"
              :disabled="!detailTracks.length"
              @click="playAll"
            >播放全部</button>
          </div>
        </div>

        <!-- 手机：封面下更多 + 常驻 -->
        <template v-if="isNarrow && showDetailSongActions">
          <button
            type="button"
            class="btn-ghost btn-sm detail-more-toggle"
            :aria-expanded="detailActionsExpanded"
            @click="detailActionsExpanded = !detailActionsExpanded"
          >
            {{ detailActionsExpanded ? '收起' : '更多' }}
          </button>
          <div class="detail-keep-row">
            <div
              v-if="onlineTrackCount"
              class="dl-wrap batch-dl-wrap"
            >
              <button
                class="btn-ghost btn-sm"
                :disabled="!onlineTrackCount || pacedBusy"
                @click.stop="togglePacedQualityMenu($event)"
              >
                {{ pacedBusy ? '创建中…' : `下载歌单 (${onlineTrackCount})` }}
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
              v-if="canEditSelected && isImportedSelected"
              class="btn-ghost btn-sm"
              :disabled="syncingRemote"
              @click="syncRemote"
            >
              {{ syncingRemote ? '更新中…' : '更新歌单' }}
            </button>
          </div>
          <div
            v-if="detailActionsExpanded"
            class="detail-actions detail-actions-more is-narrow"
          >
            <button
              v-if="hasDlnaCastActivity"
              class="btn-ghost btn-sm"
              type="button"
              :disabled="!castBatchCount || castBusy"
              @click="castBatch"
            >{{ castBusy ? '加入中…' : (selectedCount ? `加入投屏 (${selectedCount})` : '全部加入投屏') }}</button>
            <button
              v-if="canEditSelected && isImportedSelected"
              class="btn-ghost btn-sm"
              :disabled="syncingLocal"
              @click="syncLocal"
            >
              {{ syncingLocal ? '同步中…' : '同步本地' }}
            </button>
            <div
              v-if="onlineTrackCount"
              class="dl-wrap batch-dl-wrap"
            >
              <button
                class="btn-ghost btn-sm"
                :disabled="!selectedDownloadCount || batchDownloading"
                @click.stop="toggleBatchQualityMenu($event)"
              >
                {{ batchDownloading ? '创建中…' : `批量下载${selectedDownloadCount ? ` (${selectedDownloadCount})` : ''}` }}
              </button>
              <div class="quality-menu" v-if="showBatchQualityMenu" :style="batchMenuStyle" @click.stop>
                <div class="quality-menu-title">批量音质：仅下载已勾选的歌曲</div>
                <template v-if="batchQualities.length">
                  <button
                    v-for="q in batchQualities"
                    :key="q"
                    class="quality-option"
                    @click="downloadBatch(q)"
                  >{{ getQualityLabel(q) }}</button>
                </template>
                <div v-else class="quality-empty">所选歌曲暂无可用音质信息</div>
              </div>
            </div>
            <button v-if="canEditSelected" class="btn-ghost btn-sm" @click="openEdit">编辑歌单</button>
            <button
              v-if="canEditSelected"
              class="btn-ghost btn-sm"
              :disabled="!detailTracks.length || dedupBusy"
              @click="openDedupModal"
            >
              歌单去重
            </button>
            <button
              class="btn-ghost btn-sm detail-action-join"
              :disabled="!selectedCount"
              @click="openBatchPickPlaylist"
            >
              加入其他歌单{{ selectedCount ? ` (${selectedCount})` : '' }}
            </button>
            <button v-if="canEditSelected" class="btn-ghost btn-sm" @click="showAddModal = true">添加歌曲</button>
            <button v-if="canEditSelected" class="btn-ghost btn-sm btn-danger-hover" @click="openDeletePlaylistModal">删除歌单</button>
          </div>
        </template>
      </div>

      <div v-if="isFavoritesSelected" class="fav-tabs" role="tablist" aria-label="收藏分类">
        <button
          type="button"
          class="fav-tab"
          :class="{ active: favTab === 'songs' }"
          @click="favTab = 'songs'"
        >单曲 {{ selectedCard.count }}</button>
        <button
          type="button"
          class="fav-tab"
          :class="{ active: favTab === 'albums' }"
          @click="favTab = 'albums'"
        >专辑 {{ favoriteAlbums.length }}</button>
        <button
          type="button"
          class="fav-tab"
          :class="{ active: favTab === 'artists' }"
          @click="favTab = 'artists'"
        >歌手 {{ favoriteArtists.length }}</button>
      </div>

      <div v-else-if="isRecentSelected" class="fav-tabs" role="tablist" aria-label="最近播放分类">
        <button
          type="button"
          class="fav-tab"
          :class="{ active: recentTypeTab === 'songs' }"
          @click="recentTypeTab = 'songs'"
        >单曲 {{ selectedCard.count }}</button>
        <button
          type="button"
          class="fav-tab"
          :class="{ active: recentTypeTab === 'albums' }"
          @click="recentTypeTab = 'albums'"
        >专辑 {{ recentAlbums.length }}</button>
        <button
          type="button"
          class="fav-tab"
          :class="{ active: recentTypeTab === 'artists' }"
          @click="recentTypeTab = 'artists'"
        >歌手 {{ recentArtists.length }}</button>
      </div>

      <div v-else-if="isPlayRankSelected" class="fav-tabs" role="tablist" aria-label="最多播放分类">
        <button
          type="button"
          class="fav-tab"
          :class="{ active: playRankTypeTab === 'songs' }"
          @click="playRankTypeTab = 'songs'"
        >单曲 {{ playRankSongTracks.length }}</button>
        <button
          type="button"
          class="fav-tab"
          :class="{ active: playRankTypeTab === 'albums' }"
          @click="playRankTypeTab = 'albums'"
        >专辑 {{ playRankAlbums.length }}</button>
        <button
          type="button"
          class="fav-tab"
          :class="{ active: playRankTypeTab === 'artists' }"
          @click="playRankTypeTab = 'artists'"
        >歌手 {{ playRankArtists.length }}</button>
      </div>

      <template v-if="isFavoritesSelected && favTab === 'albums'">
        <div v-if="!favoriteAlbums.length" class="detail-empty">
          <p>暂无收藏专辑</p>
        </div>
        <div v-else class="fav-album-grid">
          <div v-for="album in favoriteAlbums" :key="album.id" class="fav-album-card">
            <button type="button" class="album-card" @click="openFavAlbum(album)">
              <div class="album-cover">
                <CoverArt :src="album.cover" />
              </div>
              <div class="album-name" :title="album.name">{{ album.name }}</div>
              <div class="album-artist" :title="album.artist">{{ album.artist }}</div>
            </button>
            <button type="button" class="btn-ghost btn-sm fav-card-unfav" @click="toggleFavoriteAlbum(album)">取消收藏</button>
          </div>
        </div>
      </template>
      <template v-else-if="isFavoritesSelected && favTab === 'artists'">
        <div v-if="!favoriteArtists.length" class="detail-empty">
          <p>暂无收藏歌手</p>
        </div>
        <div v-else class="fav-artist-grid">
          <div v-for="artist in favoriteArtists" :key="artist.id" class="fav-artist-wrap">
            <button type="button" class="artist-card" @click="openFavArtist(artist)">
              <div class="artist-card-cover">
                <CoverArt v-if="favArtistCover(artist)" :src="favArtistCover(artist)" />
                <div v-else class="artist-avatar-fallback">{{ artistInitial(artist.name) }}</div>
              </div>
              <div class="artist-card-name">{{ artist.name }}</div>
              <div class="artist-card-meta">{{ favArtistSongCount(artist) }} 首 · {{ favArtistAlbumCount(artist) }} 张专辑</div>
            </button>
            <button type="button" class="btn-ghost btn-sm fav-card-unfav" @click="toggleFavoriteArtist(artist)">取消收藏</button>
          </div>
        </div>
      </template>
      <template v-else-if="isRecentSelected && recentTypeTab === 'albums'">
        <div v-if="!recentAlbums.length" class="detail-empty">
          <p>暂无最近播放专辑</p>
        </div>
        <div v-else class="fav-album-grid">
          <div v-for="album in recentAlbums" :key="album.id" class="fav-album-card">
            <button type="button" class="album-card" @click="openHistoryAlbum(album)">
              <div class="album-cover">
                <CoverArt :src="album.cover" />
              </div>
              <div class="album-name" :title="album.name">{{ album.name }}</div>
              <div class="album-artist" :title="album.artist">{{ album.artist }}</div>
            </button>
          </div>
        </div>
      </template>
      <template v-else-if="isRecentSelected && recentTypeTab === 'artists'">
        <div v-if="!recentArtists.length" class="detail-empty">
          <p>暂无最近播放歌手</p>
        </div>
        <div v-else class="fav-artist-grid">
          <div v-for="artist in recentArtists" :key="artist.id" class="fav-artist-wrap">
            <button type="button" class="artist-card" @click="openHistoryArtist(artist)">
              <div class="artist-card-cover">
                <CoverArt v-if="artist.cover" :src="artist.cover" />
                <div v-else class="artist-avatar-fallback">{{ artistInitial(artist.name) }}</div>
              </div>
              <div class="artist-card-name">{{ artist.name }}</div>
            </button>
          </div>
        </div>
      </template>
      <template v-else-if="isPlayRankSelected && playRankTypeTab === 'albums'">
        <div v-if="!playRankAlbums.length" class="detail-empty">
          <p>{{ playRankRange === 'week' ? '最近一周暂无专辑播放记录' : '暂无专辑播放记录' }}</p>
        </div>
        <div v-else class="fav-album-grid">
          <div v-for="album in playRankAlbums" :key="album.id" class="fav-album-card">
            <button type="button" class="album-card" @click="openHistoryAlbum(album)">
              <div class="album-cover">
                <CoverArt :src="album.cover" />
              </div>
              <div class="album-name" :title="album.name">{{ album.name }}</div>
              <div class="album-artist" :title="album.artist">{{ album.artist }} · {{ album.playCount }} 次</div>
            </button>
          </div>
        </div>
      </template>
      <template v-else-if="isPlayRankSelected && playRankTypeTab === 'artists'">
        <div v-if="!playRankArtists.length" class="detail-empty">
          <p>{{ playRankRange === 'week' ? '最近一周暂无歌手播放记录' : '暂无歌手播放记录' }}</p>
        </div>
        <div v-else class="fav-artist-grid">
          <div v-for="artist in playRankArtists" :key="artist.id" class="fav-artist-wrap">
            <button type="button" class="artist-card" @click="openHistoryArtist(artist)">
              <div class="artist-card-cover">
                <CoverArt v-if="artist.cover" :src="artist.cover" />
                <div v-else class="artist-avatar-fallback">{{ artistInitial(artist.name) }}</div>
              </div>
              <div class="artist-card-name">{{ artist.name }}</div>
              <div class="artist-card-meta">{{ artist.playCount }} 次 · {{ artist.songCount }} 首 · {{ artist.albumCount }} 张专辑</div>
            </button>
          </div>
        </div>
      </template>
      <div v-else-if="!detailTracks.length" class="detail-empty">
        <p>{{
          isFavoritesSelected
            ? '暂无收藏单曲'
            : (isPlayRankSelected
              ? (playRankRange === 'week' ? '最近一周暂无播放记录' : '暂无播放记录')
              : (isRecentSelected ? '暂无最近播放' : '暂无歌曲'))
        }}</p>
        <button v-if="canEditSelected" class="btn-primary btn-sm" @click="showAddModal = true">添加歌曲</button>
      </div>
      <template v-else>
        <div v-if="activePlaylistJob && (activePlaylistJob.status === 'active' || activePlaylistJob.status === 'paused')" class="paced-job-wrap">
          <PlaylistPacedJobPanel
            :job="activePlaylistJob"
            @updated="onPacedJobUpdated"
            @cancelled="activePlaylistJob = null"
            @toast="onPacedToast"
          />
        </div>
        <div class="detail-song-bar">
          <div class="track-list-toolbar">
            <label class="batch-select-all">
              <input
                type="checkbox"
                :checked="pageAllSelected"
                :indeterminate.prop="pageSomeSelected && !pageAllSelected"
                @change="toggleSelectPage"
              />
              全选本页
            </label>
            <button
              type="button"
              class="btn-ghost btn-sm"
              :disabled="!detailTracks.length"
              @click="toggleSelectAll"
            >
              {{ allSelected ? '取消全选' : `全选 (${detailTracks.length})` }}
            </button>
            <button
              v-if="onlineTrackCount"
              type="button"
              class="btn-ghost btn-sm"
              :disabled="!onlineTrackCount"
              @click="toggleSelectAllOnline"
            >
              {{ allOnlineSelected ? '取消全选网络曲' : `全选网络曲 (${onlineTrackCount})` }}
            </button>
            <button
              type="button"
              class="btn-ghost btn-sm toolbar-join"
              :class="{ 'is-idle': !selectedCount }"
              :disabled="!selectedCount"
              @click="openBatchPickPlaylist"
            >
              加入其他歌单{{ selectedCount ? ` (${selectedCount})` : '' }}
            </button>
            <button
              v-if="hasDlnaCastActivity"
              type="button"
              class="btn-ghost btn-sm"
              :disabled="!castBatchCount || castBusy"
              @click="castBatch"
            >
              {{ castBusy ? '加入中…' : (selectedCount ? `加入投屏 (${selectedCount})` : '全部加入投屏') }}
            </button>
            <span v-if="selectedCount" class="batch-count">已选 {{ selectedCount }}</span>
          </div>
          <!-- 大屏：播放 + 操作对齐「全选本页」同一行靠右 -->
          <div
            v-if="!isNarrow && showDetailSongActions"
            class="detail-toolbar detail-toolbar--bar"
          >
            <button
              class="btn-primary btn-sm detail-action-play"
              :disabled="!detailTracks.length"
              @click="playAll"
            >播放全部</button>
            <div
              v-if="onlineTrackCount"
              class="dl-wrap batch-dl-wrap"
            >
              <button
                class="btn-ghost btn-sm"
                :disabled="!onlineTrackCount || pacedBusy"
                @click.stop="togglePacedQualityMenu($event)"
              >
                {{ pacedBusy ? '创建中…' : `下载歌单 (${onlineTrackCount})` }}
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
              v-if="canEditSelected && isImportedSelected"
              class="btn-ghost btn-sm"
              :disabled="syncingRemote"
              @click="syncRemote"
            >
              {{ syncingRemote ? '更新中…' : '更新歌单' }}
            </button>
            <button
              v-if="hasDlnaCastActivity"
              class="btn-ghost btn-sm"
              type="button"
              :disabled="!castBatchCount || castBusy"
              @click="castBatch"
            >{{ castBusy ? '加入中…' : (selectedCount ? `加入投屏 (${selectedCount})` : '全部加入投屏') }}</button>
            <button
              v-if="canEditSelected && isImportedSelected"
              class="btn-ghost btn-sm"
              :disabled="syncingLocal"
              @click="syncLocal"
            >
              {{ syncingLocal ? '同步中…' : '同步本地' }}
            </button>
            <div
              v-if="onlineTrackCount"
              class="dl-wrap batch-dl-wrap"
            >
              <button
                class="btn-ghost btn-sm"
                :disabled="!selectedDownloadCount || batchDownloading"
                @click.stop="toggleBatchQualityMenu($event)"
              >
                {{ batchDownloading ? '创建中…' : `批量下载${selectedDownloadCount ? ` (${selectedDownloadCount})` : ''}` }}
              </button>
              <div class="quality-menu" v-if="showBatchQualityMenu" :style="batchMenuStyle" @click.stop>
                <div class="quality-menu-title">批量音质：仅下载已勾选的歌曲</div>
                <template v-if="batchQualities.length">
                  <button
                    v-for="q in batchQualities"
                    :key="q"
                    class="quality-option"
                    @click="downloadBatch(q)"
                  >{{ getQualityLabel(q) }}</button>
                </template>
                <div v-else class="quality-empty">所选歌曲暂无可用音质信息</div>
              </div>
            </div>
            <button v-if="canEditSelected" class="btn-ghost btn-sm" @click="openEdit">编辑歌单</button>
            <button
              v-if="canEditSelected"
              class="btn-ghost btn-sm"
              :disabled="!detailTracks.length || dedupBusy"
              @click="openDedupModal"
            >
              歌单去重
            </button>
            <button
              class="btn-ghost btn-sm detail-action-join"
              :disabled="!selectedCount"
              @click="openBatchPickPlaylist"
            >
              加入其他歌单{{ selectedCount ? ` (${selectedCount})` : '' }}
            </button>
            <button v-if="canEditSelected" class="btn-ghost btn-sm" @click="showAddModal = true">添加歌曲</button>
            <button v-if="canEditSelected" class="btn-ghost btn-sm btn-danger-hover" @click="openDeletePlaylistModal">删除歌单</button>
          </div>
        </div>
        <div class="track-list">
          <div
            v-for="(song, i) in pagedTracks"
            :key="song.key"
            class="track-row"
            :class="{ active: isPlayingSong(song), hovered: hoverKey === song.key }"
            @mouseenter="hoverKey = song.key"
            @mouseleave="hoverKey = ''"
            @dblclick="playOne(song)"
          >
            <div class="track-lead">
              <label class="track-check" @click.stop>
                <input
                  type="checkbox"
                  :checked="selectedDownloadKeys.has(song.key)"
                  @change="toggleSelect(song)"
                />
              </label>
              <span class="track-index">{{ listStart + i + 1 }}</span>
            </div>
            <button
              type="button"
              class="song-cover-btn"
              :class="{ rippling: tappingSongKey === song.key }"
              @click="onTrackCoverClick(song)"
            >
              <div class="song-cover-media">
                <CoverArt :src="song.picUrl || song.img" />
              </div>
              <span class="song-cover-ripple" aria-hidden="true" />
              <span
                v-if="showCoverOverlay(song)"
                class="song-play-overlay"
              >
                <svg v-if="isCoverPauseIcon(song)" viewBox="0 0 24 24" width="18" height="18" fill="currentColor" aria-hidden="true">
                  <rect x="6" y="5" width="4" height="14" rx="1"/>
                  <rect x="14" y="5" width="4" height="14" rx="1"/>
                </svg>
                <svg v-else viewBox="0 0 24 24" width="18" height="18" fill="currentColor" aria-hidden="true">
                  <polygon points="7,3 21,12 7,21"/>
                </svg>
              </span>
            </button>
            <div class="track-meta">
              <div class="track-name-row">
                <span class="track-name" :title="song.name">{{ song.name }}</span>
              </div>
              <div class="track-sub-row">
                <span v-if="song.isLocal" class="track-origin-badge local">本地</span>
                <span v-else class="track-origin-badge online">{{ onlineBadgeLabel(song) }}</span>
                <TrackMetaLinks
                  class="track-artist"
                  :mode="song.isLocal ? 'library' : 'online'"
                  :singer="song.singer"
                  :album="song.album"
                  :source="song.isLocal ? 'local' : (song.source || playlistSource)"
                  :album-id="song.albumId || song.albumMid || song.albummid || ''"
                  :artist-id="song.artistId || song.singerId || song.singerMid || ''"
                />
                <span
                  v-if="isPlayRankSelected && song.playCount"
                  class="track-play-count track-play-count--inline"
                >{{ song.playCount }}次</span>
              </div>
              <div v-if="trackTagsText(song)" class="track-tags">{{ trackTagsText(song) }}</div>
            </div>
            <span v-if="isPlayRankSelected" class="track-play-count-col">
              <span
                v-if="song.playCount"
                class="track-play-count track-play-count--side"
              >{{ song.playCount }}次</span>
            </span>
            <MobileRowActions
              class="track-row-actions"
              :open="actionsOpenKey === song.key"
              @toggle="toggleRowActions(song.key)"
              @close="actionsOpenKey = ''"
            >
              <button type="button" class="icon-action-btn" title="加入试听列表" @click.stop="queueOne(song)">
                <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>
              </button>
              <button
                v-if="hasDlnaCastActivity"
                type="button"
                class="icon-action-btn"
                :class="{ added: songInCast(song) }"
                :title="songInCast(song) ? '已在投屏列表' : '添加到投屏播放'"
                @click.stop="castOne(song)"
              >
                <svg v-if="songInCast(song)" viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><polyline points="20 6 9 17 4 12" stroke="currentColor" stroke-width="2" fill="none"/></svg>
                <CastIcon v-else :size="16" />
              </button>
              <button type="button" class="icon-action-btn" title="加入歌单" @click.stop="openPickPlaylist(song)">
                <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15V6"/><path d="M18.5 18a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5Z"/><path d="M12 12H3"/><path d="M16 6H3"/><path d="M12 18H3"/></svg>
              </button>
              <button
                type="button"
                class="icon-action-btn"
                :class="{ 'fav-active': isFavorite(song) }"
                :title="isFavorite(song) ? '取消收藏' : '收藏'"
                @click.stop="toggleFavorite(song)"
              >
                <FavoriteIcon :size="16" :active="isFavorite(song)" />
              </button>
              <button
                v-if="canEditSelected"
                type="button"
                class="icon-action-btn danger"
                title="从歌单移除"
                @click.stop="removeSong(song)"
              >
                <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>
              </button>
              <button
                v-if="getTrackFilePath(song)"
                type="button"
                class="icon-action-btn danger"
                title="删除本地文件"
                :disabled="deleteBusy"
                @click.stop="onDeleteSong(song)"
              >
                <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/><path d="M10 11v6M14 11v6"/><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/></svg>
              </button>
              <div v-if="!song.isLocal" class="dl-wrap">
                <button
                  type="button"
                  class="icon-action-btn dl-btn"
                  title="下载"
                  @click.stop="toggleQualityMenu(song, $event)"
                >
                  <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>
                </button>
                <div class="quality-menu" v-if="qualityMenuKey === song.key" :style="menuStyle" @click.stop>
                  <div class="quality-menu-title">选择音质</div>
                  <template v-if="getItemQualities(trackPayload(song)).length">
                    <button
                      v-for="q in getItemQualities(trackPayload(song))"
                      :key="q"
                      class="quality-option"
                      @click="downloadOne(song, q)"
                    >{{ getQualityDisplay(q, song.types) }}</button>
                  </template>
                  <div v-else class="quality-empty">暂无可用音质</div>
                </div>
              </div>
            </MobileRowActions>
          </div>
        </div>
        <ListPager
          v-model:page="trackPage"
          v-model:page-size="trackPageSize"
          :total="detailTracks.length"
        />
      </template>
    </section>

    <CreatePlaylistModal
      v-if="showCreateModal"
      :api="api"
      @close="showCreateModal = false"
      @created="onPlaylistCreated"
      @imported="onPlaylistImported"
    />

    <PlaylistEditModal
      v-if="showEditModal && editingPlaylist"
      title="编辑歌单"
      :playlist="editingPlaylist"
      @close="showEditModal = false"
      @save="confirmEdit"
    />

    <PlaylistDedupModal
      v-if="showDedupModal && selectedCard"
      :tracks="detailTracks"
      :playlist-name="selectedCard.name || ''"
      :busy="dedupBusy"
      @close="showDedupModal = false"
      @confirm="confirmDedup"
    />

    <AddToPlaylistModal
      v-if="showAddModal && canEditSelected"
      :playlist-id="selectedId"
      :playlist-name="selectedCard?.name || ''"
      :existing-keys="selectedCard?.playlist?.trackKeys || []"
      @close="showAddModal = false"
      @added="onSongsAdded"
    />

    <PickPlaylistModal
      v-if="pickPlaylistTracks?.length"
      :tracks="pickPlaylistTracks"
      :source="pickPlaylistSource"
      :exclude-playlist-id="pickPlaylistExcludeId"
      @close="pickPlaylistTracks = null"
      @added="onAddedToPlaylist"
    />

    <div v-if="showDeleteModal" class="modal-overlay" @click.self="closeDeleteModal">
      <div class="confirm-modal card" role="dialog" aria-labelledby="delete-playlist-title">
        <h3 id="delete-playlist-title">{{ deleteModalTitle }}</h3>
        <p class="confirm-text">{{ deleteConfirmMessage }}</p>
        <div class="confirm-actions">
          <button type="button" class="btn-ghost btn-sm" @click="closeDeleteModal">取消</button>
          <button type="button" class="btn-danger btn-sm" @click="confirmDeleteAction">删除</button>
        </div>
      </div>
    </div>

    <div v-if="toast" class="toast" :class="toast.type">{{ toast.text }}</div>

    <BatchQualityDialog
      :plan="batchDialog"
      :preferred-label="batchPreferredLabel"
      :playlist-name="selectedCard?.name || ''"
      :busy="batchDownloading"
      :default-batch-size="pacedDefaults.batchSize"
      :default-interval-hours="pacedDefaults.intervalHours"
      @cancel="closeBatchDialog"
      @confirm="handleBatchConfirm"
    />

    <PlaylistPacedDownloadDialog
      :open="Boolean(pacedDialog)"
      :total-count="onlineTrackCount"
      :preferred="pacedDialog?.preferred || '320k'"
      :preferred-label="pacedPreferredLabel"
      :playlist-name="selectedCard?.name || ''"
      :default-batch-size="pacedDefaults.batchSize"
      :default-interval-hours="pacedDefaults.intervalHours"
      :busy="pacedBusy"
      @cancel="pacedDialog = null"
      @confirm="handlePacedConfirm"
    />
  </div>
</template>

<script setup>
import { ref, computed, onMounted, onUnmounted, watch, nextTick } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import PlaylistCover from '../components/PlaylistCover.vue'
import CoverArt from '../components/CoverArt.vue'
import MobileRowActions from '../components/MobileRowActions.vue'
import CastIcon from '../components/CastIcon.vue'
import FavoriteIcon from '../components/FavoriteIcon.vue'
import ListPager from '../components/ListPager.vue'
import TrackMetaLinks from '../components/TrackMetaLinks.vue'
import { useListPageSize } from '../composables/useListPageSize.js'
import PlaylistEditModal from '../components/PlaylistEditModal.vue'
import PlaylistDedupModal from '../components/PlaylistDedupModal.vue'
import CreatePlaylistModal from '../components/CreatePlaylistModal.vue'
import AddToPlaylistModal from '../components/AddToPlaylistModal.vue'
import PickPlaylistModal from '../components/PickPlaylistModal.vue'
import BatchQualityDialog from '../components/BatchQualityDialog.vue'
import PlaylistPacedDownloadDialog from '../components/PlaylistPacedDownloadDialog.vue'
import PlaylistPacedJobPanel from '../components/PlaylistPacedJobPanel.vue'
import { useBatchDownload, formatBatchDownloadToast } from '../composables/useBatchDownload.js'
import { formatPacedStartToast } from '../composables/usePacedJobUi.js'
import { buildBatchDownloadTasks } from '../utils/musicPayload.js'
import { onWS } from '../ws.js'
import { platformLabel } from '../utils/platforms.js'
import { getQualityLabel, getQualityDisplay } from '../utils/quality.js'
import { buildDownloadTask, getItemQualities } from '../utils/musicPayload.js'
import { useQualityMenuPosition } from '../utils/qualityMenu.js'
import {
  playItem, addToQueue, isInQueue, isPlayingItem, isPaused, startPlayTracks,
  hasDlnaCastActivity, isInCastQueue, requestAddToCastQueue, requestAddManyToCastQueue,
} from '../stores/player.js'
import { formatTrackTags } from '../utils/format.js'
import { getTrackFilePath } from '../utils/trackPath.js'
import { confirmDeleteLibraryTrack } from '../utils/deleteLibraryFile.js'
import { countAutoFillColumns } from '../utils/grid.js'
import {
  libraryTracks,
  libraryScanned,
  libraryTrackTotal,
  buildPlaylistCards,
  loadPlaylistCardsFromServer,
  rebuildPlaylistCardsLocal,
  playlistCardsRevision,
  SMART_PLAYLIST_IDS,
  ROAM_PLAYLIST_ID,
  ROAM_PICK_SIZE,
  updatePlaylist,
  removeTrackFromPlaylist,
  removeTracksFromPlaylist,
  deletePlaylist,
  deletePlaylists,
  isCustomPlaylist,
  isImportedPlaylist,
  getCustomPlaylist,
  syncPlaylistLocalTracks,
  refreshImportedPlaylistFromNetwork,
  countPlaylistTrackOrigins,
  snapshotToPlayTrack,
  scanLibrary,
  isFavorite,
  toggleFavorite,
  favoriteAlbums,
  favoriteArtists,
  toggleFavoriteAlbum,
  toggleFavoriteArtist,
  artistFromId,
  artistToId,
  randomPickLibraryTracks,
  setRoamTracks,
  ensureRoamPickPool,
  getPlayRankEntries,
  getPlayRankAlbumEntries,
  getPlayRankArtistEntries,
  getRecentAlbumEntries,
  getRecentArtistEntries,
  resolvePlayRankTrack,
  playStats,
  recentPlays,
} from '../stores/library.js'
import { encodeAlbumId } from '../utils/albumId.js'
import { currentUser } from '../utils/auth.js'
import { api } from '../api.js'
import { useProgressiveTrackCovers } from '../composables/useProgressiveTrackCovers.js'
import { assertActiveSourceForDownload } from '../stores/downloadGuard.js'

const route = useRoute()
const router = useRouter()
const selectedId = ref('')
const trackPage = ref(1)
const { pageSize: trackPageSize } = useListPageSize()
const showCreateModal = ref(false)
const showEditModal = ref(false)
const showAddModal = ref(false)
const showDeleteModal = ref(false)
/** single | selected | empty | imported */
const deleteMode = ref('single')
const manageMode = ref(false)
/** 手机端歌单操作：默认收起次要按钮 */
const detailActionsExpanded = ref(false)
const manageSelectedIds = ref(new Set())
const showDedupModal = ref(false)
const dedupBusy = ref(false)
const toast = ref(null)
const castBusy = ref(false)
const hoverKey = ref('')
const actionsOpenKey = ref('')
const tappingSongKey = ref('')
const deleteBusy = ref(false)

function toggleRowActions(key) {
  actionsOpenKey.value = actionsOpenKey.value === key ? '' : key
}
const coverPendingPauseKey = ref('')
const isNarrow = ref(false)
const showAllPlaylistCards = ref(false)
const playlistScrollEl = ref(null)
const playlistGridEl = ref(null)
const playlistCols = ref(4)
/** 全部歌单页桌面端只预览一行；音乐库首页仍为两行 */
const PLAYLIST_GRID_ROWS = 1
const playlistPreviewLimit = computed(() => Math.max(PLAYLIST_GRID_ROWS, playlistCols.value * PLAYLIST_GRID_ROWS))
const pickPlaylistTracks = ref(null)
const pickPlaylistSource = ref('local')
const pickPlaylistExcludeId = ref('')
const syncingLocal = ref(false)
const syncingRemote = ref(false)
const qualityMenuKey = ref('')
const showBatchQualityMenu = ref(false)
const showPacedQualityMenu = ref(false)
const selectedDownloadKeys = ref(new Set())
const pacedDialog = ref(null)
const pacedBusy = ref(false)
const pacedDefaults = ref({ batchSize: 50, intervalHours: 24 })
const activePlaylistJob = ref(null)
const randomPlaying = ref(false)
const { menuStyle, positionMenu, clearMenuPosition } = useQualityMenuPosition()
const { menuStyle: batchMenuStyle, positionMenu: positionBatchMenu, clearMenuPosition: clearBatchMenuPosition } = useQualityMenuPosition()
const { menuStyle: pacedMenuStyle, positionMenu: positionPacedMenu, clearMenuPosition: clearPacedMenuPosition } = useQualityMenuPosition()
let narrowMq = null
let playlistGridRo = null
const wsUnsubs = []

function updatePlaylistCols() {
  const w = playlistGridEl.value?.clientWidth || 0
  playlistCols.value = countAutoFillColumns(w, { minSize: 260, gap: 18 })
}

const playlistSource = computed(() => editingPlaylist.value?.importSource || '')

const {
  batchDialog,
  batchDownloading,
  startBatchDownload,
  confirmBatchDialog,
  closeBatchDialog,
  getBatchQualities,
} = useBatchDownload({
  getSource: () => playlistSource.value,
  getPlaylistName: () => selectedCard.value?.name || '',
  getPlaylistId: () => selectedId.value || '',
  onCompleted: (count, summary) => {
    if (summary?.job?.status === 'active' || summary?.job?.status === 'paused') activePlaylistJob.value = summary.job
    else if (summary?.job) activePlaylistJob.value = null
    showToast(formatBatchDownloadToast(count, summary), 'success')
    selectedDownloadKeys.value = new Set()
  },
  onError: (e) => showToast(e.message || '下载失败', 'error'),
})

function updateNarrow() {
  // 与侧栏紧凑布局一致：平板/手机用小封面网格，避免大卡多列撑满屏
  isNarrow.value = narrowMq?.matches ?? window.innerWidth <= 1100
}

const allCards = ref([])
const cardsLoading = ref(false)
/** 含隐藏卡，仅用于详情页查找；展示列表过滤 hidden */
const visibleCards = computed(() => allCards.value.filter((c) => !c.hidden))
const customCards = computed(() => visibleCards.value.filter((c) => !SMART_PLAYLIST_IDS.has(c.id)))
const smartCards = computed(() => visibleCards.value.filter((c) => SMART_PLAYLIST_IDS.has(c.id)))
/** 「漫游播放」入口始终置顶；有曲目时一并置顶「漫游歌单」。最多播放固定在最近播放前；有自定义歌单时仍保留这两项 */
const sourceCards = computed(() => {
  const entry = smartCards.value.find((c) => c.id === 'random-start')
  const roam = smartCards.value.find((c) => c.id === 'roam')
  const playRank = smartCards.value.find((c) => c.id === 'play-rank')
  const recent = smartCards.value.find((c) => c.id === 'recent-played')
  if (customCards.value.length) {
    return [entry, roam, playRank, recent, ...customCards.value].filter(Boolean)
  }
  const rest = smartCards.value.filter((c) => c.id !== 'random-start' && c.id !== 'roam')
  return [entry, roam, ...rest].filter(Boolean)
})
const gridCards = computed(() => {
  if (isNarrow.value || showAllPlaylistCards.value) return sourceCards.value
  return sourceCards.value.slice(0, playlistPreviewLimit.value)
})
const showPlaylistMoreBtn = computed(() => (
  !isNarrow.value && sourceCards.value.length > playlistPreviewLimit.value
))
const selectedCard = computed(() => allCards.value.find(c => c.id === selectedId.value) || null)
const isFavoritesSelected = computed(() => selectedId.value === 'favorites')
const isPlayRankSelected = computed(() => selectedId.value === 'play-rank')
const isRecentSelected = computed(() => selectedId.value === 'recent-played')
/** week=最近一周 · all=所有时间 */
const playRankRange = ref('week')
const favTab = ref('songs')
const recentTypeTab = ref('songs')
const playRankTypeTab = ref('songs')
const showDetailSongActions = computed(() => {
  if (isFavoritesSelected.value) return favTab.value === 'songs'
  if (isRecentSelected.value) return recentTypeTab.value === 'songs'
  if (isPlayRankSelected.value) return playRankTypeTab.value === 'songs'
  return true
})
const recentAlbums = computed(() => {
  void recentPlays.value
  return getRecentAlbumEntries()
})
const recentArtists = computed(() => {
  void recentPlays.value
  return getRecentArtistEntries()
})
const playRankAlbums = computed(() => {
  void playStats.value
  return getPlayRankAlbumEntries(playRankRange.value)
})
const playRankArtists = computed(() => {
  void playStats.value
  return getPlayRankArtistEntries(playRankRange.value)
})
/** 收藏歌手卡片：歌曲数/专辑数均来自搜索索引；点进详情页歌曲仍只列本地 */
const favArtistAvatars = ref({})
/** @type {import('vue').Ref<Record<string, { localTracks: number, songCount: number, albumCount: number, at: number }>>} */
const favArtistStats = ref({})
const FAV_ARTIST_STATS_TTL_MS = 7 * 24 * 60 * 60 * 1000
let favArtistMetaSeq = 0

function favArtistStatsStorageKey() {
  try {
    const uid = String(currentUser?.value?.id || currentUser?.id || '').trim()
    return uid ? `lemon-fav-artist-stats:v9:${uid}` : 'lemon-fav-artist-stats:v9'
  } catch {
    return 'lemon-fav-artist-stats:v9'
  }
}

function readFavArtistStatsCache() {
  try {
    const raw = JSON.parse(localStorage.getItem(favArtistStatsStorageKey()) || '{}')
    return raw && typeof raw === 'object' ? raw : {}
  } catch {
    return {}
  }
}

function writeFavArtistStatsCache(map) {
  try {
    localStorage.setItem(favArtistStatsStorageKey(), JSON.stringify(map || {}))
  } catch { /* ignore quota */ }
}

function favArtistName(artist) {
  return String(artist?.name || artistFromId(artist?.id) || '').trim()
}

function favArtistCover(artist) {
  const name = favArtistName(artist)
  return name ? String(favArtistAvatars.value[name] || '').trim() : ''
}

function favArtistSongCount(artist) {
  const name = favArtistName(artist)
  if (!name) return 0
  const hit = favArtistStats.value[name]
  if (hit && Number(hit.songCount) > 0) return Math.max(0, Number(hit.songCount) || 0)
  return 0
}

function favArtistAlbumCount(artist) {
  const name = favArtistName(artist)
  if (!name) return 0
  const hit = favArtistStats.value[name]
  if (hit && Number.isFinite(hit.albumCount) && hit.albumCount > 0) {
    return Math.max(0, Number(hit.albumCount) || 0)
  }
  return 0
}

function pickMetaByName(map, name) {
  if (!map || !name) return null
  if (map[name]) return map[name]
  const key = Object.keys(map).find((k) => k.toLowerCase() === name.toLowerCase())
  return key ? map[key] : null
}

async function loadFavArtistMeta() {
  if (!isFavoritesSelected.value || favTab.value !== 'artists') return
  const seq = ++favArtistMetaSeq
  const list = favoriteArtists.value || []
  const names = list.map((a) => favArtistName(a)).filter(Boolean)
  if (!names.length) return

  const cache = readFavArtistStatsCache()
  const now = Date.now()
  const nextStats = { ...favArtistStats.value }
  const nextAvatars = { ...favArtistAvatars.value }

  // 先用本地缓存上屏
  for (const artist of list) {
    const name = favArtistName(artist)
    if (!name) continue
    const cached = cache[name]
    const songCount = Number(cached?.songCount) > 0 ? Number(cached.songCount) : 0
    const albumCount = Number(cached?.albumCount) > 0 && Number(cached.albumCount) !== 500
      ? Number(cached.albumCount)
      : 0
    const img = String(nextAvatars[name] || cached?.img || '').trim()
    nextStats[name] = {
      localTracks: Number(cached?.localTracks) || 0,
      songCount,
      albumCount,
      at: Number(cached?.at) || now,
    }
    if (img) nextAvatars[name] = img
  }
  favArtistStats.value = nextStats
  favArtistAvatars.value = nextAvatars

  // 读服务端索引（搜索歌手的歌曲数/专辑数）；缺项后台 ensure
  let indexMap = {}
  try {
    const metaRes = await api.library.artistMeta(names, { ensure: true })
    if (seq !== favArtistMetaSeq) return
    indexMap = metaRes?.data || metaRes || {}
  } catch {
    indexMap = {}
  }

  const stillMissing = []
  for (const name of names) {
    if (seq !== favArtistMetaSeq) return
    const hit = pickMetaByName(indexMap, name)
    const algoOk = !(hit && Number(hit.algo) > 0 && Number(hit.algo) < 5)
    const songCount = algoOk ? (Number(hit?.songCount) || 0) : 0
    const albumCount = algoOk ? (Number(hit?.albumCount) || 0) : 0
    const img = String(hit?.img || nextAvatars[name] || '').trim()
    const resolvedSongs = songCount > 0 ? songCount : (Number(cache[name]?.songCount) || 0)
    const resolvedAlbums = albumCount > 0 && albumCount !== 500
      ? albumCount
      : (Number(cache[name]?.albumCount) || 0)
    if (!(resolvedAlbums > 0) || !(resolvedSongs > 0)) stillMissing.push(name)
    nextStats[name] = {
      localTracks: nextStats[name]?.localTracks || 0,
      songCount: resolvedSongs,
      albumCount: resolvedAlbums,
      at: now,
    }
    favArtistStats.value = { ...favArtistStats.value, [name]: nextStats[name] }
    if (img) {
      nextAvatars[name] = img
      favArtistAvatars.value = { ...favArtistAvatars.value, [name]: img }
    }
    cache[name] = {
      localTracks: nextStats[name].localTracks,
      songCount: resolvedSongs,
      albumCount: resolvedAlbums,
      img,
      at: now,
    }
  }

  if (seq === favArtistMetaSeq) writeFavArtistStatsCache(cache)

  if (stillMissing.length && seq === favArtistMetaSeq) {
    const poll = (delayMs) => {
      window.setTimeout(() => {
        if (seq !== favArtistMetaSeq) return
        void (async () => {
          try {
            const pending = stillMissing.filter((n) => {
              const s = favArtistStats.value[n]
              return !(Number(s?.albumCount) > 0 && Number(s?.songCount) > 0)
            })
            if (!pending.length) return
            const again = await api.library.artistMeta(pending, { ensure: true })
            if (seq !== favArtistMetaSeq) return
            const map = again?.data || again || {}
            const cache2 = readFavArtistStatsCache()
            const t = Date.now()
            for (const name of pending) {
              const hit = pickMetaByName(map, name)
              const algoOk = !(hit && Number(hit.algo) > 0 && Number(hit.algo) < 5)
              const songCount = algoOk ? (Number(hit?.songCount) || 0) : 0
              const albumCount = algoOk ? (Number(hit?.albumCount) || 0) : 0
              if (!(albumCount > 0) && !(songCount > 0)) continue
              const img = String(hit?.img || favArtistAvatars.value[name] || '').trim()
              const prev = favArtistStats.value[name] || {}
              const next = {
                localTracks: Number(prev.localTracks) || 0,
                songCount: songCount > 0 ? songCount : (Number(prev.songCount) || 0),
                albumCount: albumCount > 0 ? albumCount : (Number(prev.albumCount) || 0),
                at: t,
              }
              favArtistStats.value = { ...favArtistStats.value, [name]: next }
              if (img) {
                favArtistAvatars.value = { ...favArtistAvatars.value, [name]: img }
              }
              cache2[name] = { ...next, img }
            }
            writeFavArtistStatsCache(cache2)
          } catch { /* ignore */ }
        })()
      }, delayMs)
    }
    poll(8000)
    poll(20000)
  }
}

watch(
  [favoriteArtists, favTab, isFavoritesSelected],
  () => { void loadFavArtistMeta() },
  { deep: true, immediate: true },
)
const canEditSelected = computed(() => isCustomPlaylist(selectedId.value))
const isImportedSelected = computed(() => isImportedPlaylist(editingPlaylist.value))
const editingPlaylist = computed(() => getCustomPlaylist(selectedId.value))
const playRankSongTracks = computed(() => {
  if (!isPlayRankSelected.value) return []
  void playStats.value
  void libraryTracks.value
  return getPlayRankEntries(playRankRange.value)
    .map((row) => resolvePlayRankTrack(row, libraryTracks.value))
    .filter(Boolean)
})
const detailTracks = computed(() => {
  if (!selectedCard.value) return []
  if (isRecentSelected.value && recentTypeTab.value !== 'songs') return []
  if (isPlayRankSelected.value) {
    if (playRankTypeTab.value !== 'songs') return []
    return playRankSongTracks.value
  }
  return selectedCard.value.tracks || []
})
const trackOrigins = computed(() => countPlaylistTrackOrigins(detailTracks.value))
const lastRemoteSyncLabel = computed(() => {
  const ts = editingPlaylist.value?.lastRemoteSyncedAt || editingPlaylist.value?.lastSyncedAt
  if (!ts) return ''
  const d = new Date(ts)
  if (Number.isNaN(d.getTime())) return ''
  return `上次更新 ${d.toLocaleDateString('zh-CN')}`
})

const emptyCustomCards = computed(() => customCards.value.filter((c) => !Number(c.count)))
const importedCustomCards = computed(() => customCards.value.filter((c) => isImportedPlaylist(c.playlist || getCustomPlaylist(c.id))))
const emptyCustomCount = computed(() => emptyCustomCards.value.length)
const importedCustomCount = computed(() => importedCustomCards.value.length)
const manageSelectedCount = computed(() => manageSelectedIds.value.size)
const allCustomSelected = computed(() => (
  customCards.value.length > 0
  && customCards.value.every((c) => manageSelectedIds.value.has(c.id))
))

const pendingDeleteIds = computed(() => {
  if (deleteMode.value === 'empty') return emptyCustomCards.value.map((c) => c.id)
  if (deleteMode.value === 'imported') return importedCustomCards.value.map((c) => c.id)
  if (deleteMode.value === 'selected') return [...manageSelectedIds.value]
  return selectedId.value ? [selectedId.value] : []
})

const deleteModalTitle = computed(() => {
  if (deleteMode.value === 'empty') return '清理空歌单'
  if (deleteMode.value === 'imported') return '清理导入歌单'
  if (deleteMode.value === 'selected') return '删除所选歌单'
  return '删除歌单'
})

const deleteConfirmMessage = computed(() => {
  if (deleteMode.value === 'empty') {
    return `将删除 ${pendingDeleteIds.value.length} 个空歌单。删除后不可恢复，音乐库中的歌曲文件仍会保留。`
  }
  if (deleteMode.value === 'imported') {
    return `将删除 ${pendingDeleteIds.value.length} 个网络导入歌单。删除后不可恢复，音乐库中的歌曲文件仍会保留。`
  }
  if (deleteMode.value === 'selected') {
    return `将删除所选 ${pendingDeleteIds.value.length} 个歌单。删除后不可恢复，音乐库中的歌曲文件仍会保留。`
  }
  if (!selectedCard.value) return ''
  const name = selectedCard.value.name
  const count = selectedCard.value.count || 0
  if (count > 0) {
    return `歌单「${name}」内有 ${count} 首歌曲。删除后歌曲仍保留在音乐库中，确定要删除这个歌单吗？`
  }
  return `确定删除歌单「${name}」吗？此操作不可恢复。`
})

const trackTotalPages = computed(() => Math.max(1, Math.ceil((detailTracks.value.length || 0) / trackPageSize.value)))
const listStart = computed(() => (trackPage.value - 1) * trackPageSize.value)
const pagedTracks = computed(() => {
  const tracks = detailTracks.value || []
  const size = Math.max(1, Number(trackPageSize.value) || 20)
  const start = Math.max(0, (Number(trackPage.value) || 1) - 1) * size
  return tracks.slice(start, start + size)
})

watch(trackPageSize, () => {
  trackPage.value = 1
})

watch(trackTotalPages, (pages) => {
  if (trackPage.value > pages) trackPage.value = pages
})

useProgressiveTrackCovers(() => pagedTracks.value, {
  enabled: () => Boolean(selectedCard.value && !isFavoritesSelected.value),
})

const allOnlineTracks = computed(() => detailTracks.value.filter(s => !s.isLocal))
const onlineTrackCount = computed(() => allOnlineTracks.value.length)
const selectedCount = computed(() => selectedDownloadKeys.value.size)
const selectedDownloadCount = computed(() => selectedOnlineTracks.value.length)
const selectedOnlineTracks = computed(() =>
  allOnlineTracks.value.filter(s => selectedDownloadKeys.value.has(s.key))
)
const selectedTracks = computed(() =>
  detailTracks.value.filter(s => selectedDownloadKeys.value.has(s.key))
)
const batchDownloadCount = computed(() => selectedDownloadCount.value)
const batchDownloadItems = computed(() => selectedOnlineTracks.value.map(trackPayload))
const batchQualities = computed(() => getBatchQualities(batchDownloadItems.value))
const batchPreferredLabel = computed(() => {
  const q = batchDialog.value?.preferred
  return q ? getQualityLabel(q) : ''
})
const pacedQualities = computed(() => getBatchQualities(allOnlineTracks.value.map(trackPayload)))
const pacedPreferredLabel = computed(() => {
  const q = pacedDialog.value?.preferred
  return q ? getQualityLabel(q) : ''
})
const allSelected = computed(() => {
  const tracks = detailTracks.value || []
  return tracks.length > 0 && tracks.every(s => selectedDownloadKeys.value.has(s.key))
})
const allOnlineSelected = computed(() =>
  allOnlineTracks.value.length > 0
  && allOnlineTracks.value.every(s => selectedDownloadKeys.value.has(s.key))
)
const someOnlineSelected = computed(() => selectedDownloadCount.value > 0)
const pageAllSelected = computed(() =>
  pagedTracks.value.length > 0
  && pagedTracks.value.every(s => selectedDownloadKeys.value.has(s.key))
)
const pageSomeSelected = computed(() =>
  pagedTracks.value.some(s => selectedDownloadKeys.value.has(s.key))
)
const pageOnlineTracks = computed(() => pagedTracks.value.filter(s => !s.isLocal))
const pageOnlineAllSelected = computed(() =>
  pageOnlineTracks.value.length > 0
  && pageOnlineTracks.value.every(s => selectedDownloadKeys.value.has(s.key))
)
const pageOnlineSomeSelected = computed(() =>
  pageOnlineTracks.value.some(s => selectedDownloadKeys.value.has(s.key))
)

watch(selectedId, () => {
  trackPage.value = 1
  favTab.value = 'songs'
  recentTypeTab.value = 'songs'
  playRankTypeTab.value = 'songs'
  playRankRange.value = 'week'
  selectedDownloadKeys.value = new Set()
  showDedupModal.value = false
  detailActionsExpanded.value = false
  closeMenus()
  refreshActiveJob()
})

watch(playRankRange, () => {
  trackPage.value = 1
  selectedDownloadKeys.value = new Set()
})

watch([recentTypeTab, playRankTypeTab, favTab], () => {
  trackPage.value = 1
  selectedDownloadKeys.value = new Set()
})

watch(playlistCardsRevision, () => {
  if (!allCards.value.length) return
  allCards.value = rebuildPlaylistCardsLocal(allCards.value)
})

watch(() => route.query.id, (id) => {
  const next = id ? String(id) : ''
  // 首页/外链点「漫游播放」入口：直接开播，不停留在空入口卡
  if (next === 'random-start') {
    startRandomPlay()
    return
  }
  selectedId.value = next
})

watch([selectedId, playlistPreviewLimit, sourceCards], () => {
  if (isNarrow.value || showAllPlaylistCards.value || !selectedId.value) return
  const idx = sourceCards.value.findIndex((c) => c.id === selectedId.value)
  if (idx >= playlistPreviewLimit.value) showAllPlaylistCards.value = true
})

watch(selectedId, async (id) => {
  if (!id || !isNarrow.value) return
  await nextTick()
  const safe = String(id).replace(/\\/g, '\\\\').replace(/"/g, '\\"')
  const el = playlistScrollEl.value?.querySelector(`[data-playlist-id="${safe}"]`)
  el?.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
})

onMounted(async () => {
  narrowMq = window.matchMedia('(max-width: 1100px)')
  updateNarrow()
  narrowMq.addEventListener('change', updateNarrow)
  document.addEventListener('click', closeMenus)
  if (typeof ResizeObserver !== 'undefined') {
    playlistGridRo = new ResizeObserver(() => updatePlaylistCols())
    if (playlistGridEl.value) playlistGridRo.observe(playlistGridEl.value)
  }
  updatePlaylistCols()
  const q = route.query.id ? String(route.query.id) : ''
  if (q && q !== 'random-start') selectedId.value = q
  loadPacedDefaults()
  wsUnsubs.push(onWS('playlist-download:progress', (job) => {
    if (job?.playlistId && job.playlistId === selectedId.value) activePlaylistJob.value = job
  }))
  wsUnsubs.push(onWS('playlist-download:done', (job) => {
    if (job?.playlistId && job.playlistId === selectedId.value) {
      activePlaylistJob.value = null
      showToast(`歌单「${job.playlistName || ''}」循序下载已全部入队`, 'success')
    }
  }))
  wsUnsubs.push(onWS('playlist-download:cancelled', (job) => {
    if (job?.playlistId && job.playlistId === selectedId.value) activePlaylistJob.value = null
  }))
  if (!libraryScanned.value) {
    try { await scanLibrary(api, { resync: true }) } catch {}
  }
  cardsLoading.value = true
  try {
    allCards.value = await loadPlaylistCardsFromServer(api)
  } catch {
    allCards.value = buildPlaylistCards([])
  } finally {
    cardsLoading.value = false
  }
  refreshActiveJob()
  if (String(route.query.manage || '') === '1' && customCards.value.length) {
    manageMode.value = true
    showAllPlaylistCards.value = true
  }
  if (q === 'random-start') await startRandomPlay()
})

onUnmounted(() => {
  narrowMq?.removeEventListener('change', updateNarrow)
  document.removeEventListener('click', closeMenus)
  playlistGridRo?.disconnect()
  playlistGridRo = null
  while (wsUnsubs.length) {
    try { wsUnsubs.pop()?.() } catch {}
  }
})

function selectCard(card) {
  // 漫游播放入口卡：点击直接触发漫游播放并跳到漫游歌单
  if (card.id === 'random-start') {
    startRandomPlay()
    return
  }
  selectedId.value = card.id
}

/** 漫游播放入口：抽 10 首覆盖漫游歌单并立即播放 */
async function startRandomPlay() {
  if (randomPlaying.value) return
  randomPlaying.value = true
  try {
    if (!libraryScanned.value) {
      try { await scanLibrary(api, { resync: true }) } catch {}
    }
    const pool = await ensureRoamPickPool(api)
    if (!pool.length && !libraryTracks.value.length && !(libraryTrackTotal.value > 0)) {
      showToast('音乐库暂无歌曲，请先添加音乐', 'info')
      return
    }
    const picked = randomPickLibraryTracks(ROAM_PICK_SIZE, pool)
    if (!picked.length) {
      showToast('音乐库暂无歌曲，无法漫游播放', 'info')
      return
    }
    setRoamTracks(picked)
    await startPlayTracks(picked, '', { dynamic: true })
    showToast(`已开始漫游播放 ${picked.length} 首，可在漫游歌单查看`, 'success')
    selectedId.value = ROAM_PLAYLIST_ID
    if (String(route.query.id || '') !== ROAM_PLAYLIST_ID) {
      router.replace({ path: '/library/playlists', query: { id: ROAM_PLAYLIST_ID } })
    }
    void refreshPlaylistCards()
  } catch (e) {
    showToast(e?.message || '漫游播放失败', 'error')
  } finally {
    randomPlaying.value = false
  }
}

function trackPayload(song) {
  return snapshotToPlayTrack(song, song.source || playlistSource.value || (song.localPath ? 'local' : ''))
}

function songDownloadSource(song) {
  return song.source || playlistSource.value
}

function toggleSelect(song) {
  const next = new Set(selectedDownloadKeys.value)
  if (next.has(song.key)) next.delete(song.key)
  else next.add(song.key)
  selectedDownloadKeys.value = next
}

function toggleSelectPage() {
  const page = pagedTracks.value
  if (!page.length) return
  const next = new Set(selectedDownloadKeys.value)
  if (pageAllSelected.value) {
    for (const s of page) next.delete(s.key)
  } else {
    for (const s of page) next.add(s.key)
  }
  selectedDownloadKeys.value = next
}

function toggleSelectAll() {
  const tracks = detailTracks.value || []
  if (allSelected.value) {
    selectedDownloadKeys.value = new Set()
    return
  }
  selectedDownloadKeys.value = new Set(tracks.map(s => s.key))
}

function toggleSelectOnline(song) {
  if (song.isLocal) return
  toggleSelect(song)
}

function toggleSelectPageOnline() {
  const page = pageOnlineTracks.value
  if (!page.length) return
  const next = new Set(selectedDownloadKeys.value)
  if (pageOnlineAllSelected.value) {
    for (const s of page) next.delete(s.key)
  } else {
    for (const s of page) next.add(s.key)
  }
  selectedDownloadKeys.value = next
}

function toggleSelectAllOnline() {
  const next = new Set(selectedDownloadKeys.value)
  if (allOnlineSelected.value) {
    for (const s of allOnlineTracks.value) next.delete(s.key)
  } else {
    for (const s of allOnlineTracks.value) next.add(s.key)
  }
  selectedDownloadKeys.value = next
}

function toggleQualityMenu(song, event) {
  showBatchQualityMenu.value = false
  showPacedQualityMenu.value = false
  clearBatchMenuPosition()
  clearPacedMenuPosition()
  if (qualityMenuKey.value === song.key) {
    qualityMenuKey.value = ''
    clearMenuPosition()
    return
  }
  qualityMenuKey.value = song.key
  positionMenu(event?.currentTarget, { align: 'right' })
}

function toggleBatchQualityMenu(event) {
  if (!selectedDownloadCount.value) return
  qualityMenuKey.value = ''
  showPacedQualityMenu.value = false
  clearMenuPosition()
  clearPacedMenuPosition()
  showBatchQualityMenu.value = !showBatchQualityMenu.value
  if (showBatchQualityMenu.value) {
    positionBatchMenu(event?.currentTarget, { align: 'left' })
  } else {
    clearBatchMenuPosition()
  }
}

function togglePacedQualityMenu(event) {
  if (!onlineTrackCount.value) return
  qualityMenuKey.value = ''
  showBatchQualityMenu.value = false
  clearMenuPosition()
  clearBatchMenuPosition()
  showPacedQualityMenu.value = !showPacedQualityMenu.value
  if (showPacedQualityMenu.value) {
    positionPacedMenu(event?.currentTarget, { align: 'left' })
  } else {
    clearPacedMenuPosition()
  }
}

function closeMenus() {
  qualityMenuKey.value = ''
  showBatchQualityMenu.value = false
  showPacedQualityMenu.value = false
  clearMenuPosition()
  clearBatchMenuPosition()
  clearPacedMenuPosition()
}

function getBatchEntries() {
  return selectedOnlineTracks.value.map(song => ({ item: trackPayload(song), key: song.key }))
}

function onPacedToast({ text, type } = {}) {
  if (text) showToast(text, type || 'info')
}

function onPacedJobUpdated(job) {
  if (!job) return
  activePlaylistJob.value = (job.status === 'active' || job.status === 'paused') ? job : null
}

async function loadPacedDefaults() {
  try {
    const s = await api.settings.get()
    const batchSize = Number(s?.['download.playlistBatchSize']) || 50
    const intervalHours = Number(s?.['download.playlistIntervalHours']) || 24
    pacedDefaults.value = {
      batchSize: [50, 100, 200, 300, 500, 1000].includes(batchSize) ? batchSize : 50,
      intervalHours: [1, 3, 6, 12, 24, 48].includes(intervalHours) ? intervalHours : 24,
    }
  } catch {}
}

async function refreshActiveJob() {
  if (!selectedId.value) {
    activePlaylistJob.value = null
    return
  }
  try {
    const res = await api.download.activePlaylistJob(selectedId.value)
    activePlaylistJob.value = res?.job || null
  } catch {
    activePlaylistJob.value = null
  }
}

function openPacedDialog(quality) {
  closeMenus()
  pacedDialog.value = { preferred: quality }
}

async function handlePacedConfirm(payload) {
  const preferred = pacedDialog.value?.preferred || '320k'
  const entries = allOnlineTracks.value.map(song => ({ item: trackPayload(song), key: song.key }))
  if (!entries.length) return
  if (!(await assertActiveSourceForDownload())) return

  pacedBusy.value = true
  try {
    const { tasks, skippedCount } = buildBatchDownloadTasks(entries, playlistSource.value, {
      preferredQuality: preferred,
      strategy: payload.strategy,
      floorQuality: payload.floorQuality,
    })
    if (!tasks.length) {
      showToast(skippedCount ? '所选歌曲均无要求音质，未创建任务' : '没有可下载的歌曲', 'error')
      return
    }
    const res = await api.download.createPlaylistJob({
      playlistId: selectedId.value,
      playlistName: selectedCard.value?.name || '歌单',
      batchSize: payload.batchSize,
      intervalHours: payload.intervalHours,
      saveListFolder: payload.saveListFolder,
      preferredQuality: preferred,
      strategy: payload.strategy,
      floorQuality: payload.floorQuality,
      tasks,
    })
    pacedDialog.value = null
    activePlaylistJob.value = res?.job || null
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
    if (e?.code === 'JOB_EXISTS' || /已有进行中/.test(e?.message || '')) {
      showToast(e.message || '该歌单已有进行中的任务', 'error')
      refreshActiveJob()
    } else {
      showToast(e.message || '创建失败', 'error')
    }
  } finally {
    pacedBusy.value = false
  }
}

async function downloadOne(song, quality) {
  closeMenus()
  const item = trackPayload(song)
  const source = songDownloadSource(song)
  if (!(await assertActiveSourceForDownload())) return
  try {
    await api.download.add([buildDownloadTask(item, source, quality)])
    showToast(`已添加下载: ${song.name}`, 'success')
  } catch (e) {
    showToast(e.message || '下载失败', 'error')
  }
}

async function downloadBatch(quality) {
  const entries = getBatchEntries()
  if (!entries.length) return
  closeMenus()
  await startBatchDownload(entries, quality)
}

async function handleBatchConfirm(payload) {
  await confirmBatchDialog(payload)
}

function isPlayingSong(song) {
  return isPlayingItem(trackPayload(song)) && !isPaused.value
}

function isCurrentSong(song) {
  return isPlayingItem(trackPayload(song))
}

function showCoverOverlay(song) {
  return isNarrow.value || hoverKey.value === song.key || isCurrentSong(song)
}

function isCoverPauseIcon(song) {
  if (coverPendingPauseKey.value === song.key) return true
  if (!isCurrentSong(song)) return false
  return !isPaused.value
}

async function playOne(song) {
  const source = song.source || (song.localPath ? 'local' : '')
  try {
    await playItem(trackPayload(song), source)
  } catch (e) {
    showToast(e.message || '播放失败', 'error')
  }
}

async function onTrackCoverClick(song) {
  const key = song?.key || ''
  tappingSongKey.value = key
  setTimeout(() => {
    if (tappingSongKey.value === key) tappingSongKey.value = ''
  }, 560)

  if (isCurrentSong(song) && !isPaused.value) {
    coverPendingPauseKey.value = ''
  } else {
    coverPendingPauseKey.value = key
  }

  try {
    await playOne(song)
  } finally {
    if (coverPendingPauseKey.value === key) coverPendingPauseKey.value = ''
  }
}

async function playAll() {
  const list = detailTracks.value || []
  if (!list.length) return
  // 漫游歌单走动态播放：自动续填 + 已播清理
  if (selectedCard.value?.id === ROAM_PLAYLIST_ID) {
    try {
      await startPlayTracks(list, '', { dynamic: true })
    } catch (e) {
      showToast(e.message || '播放失败', 'error')
    }
    return
  }
  for (const s of list) {
    const source = s.source || (s.localPath ? 'local' : '')
    addToQueue(trackPayload(s), source)
  }
  const first = list[0]
  await playItem(trackPayload(first), first.source || (first.localPath ? 'local' : ''))
}

function queueOne(song) {
  const source = song.source || (song.localPath ? 'local' : '')
  const track = trackPayload(song)
  if (isInQueue(track, source)) {
    showToast('已在试听列表', 'info')
    return
  }
  addToQueue(track, source)
  showToast(`已加入列表: ${song.name}`, 'success')
}

function songInCast(song) {
  const source = song.source || (song.localPath ? 'local' : '')
  return isInCastQueue(trackPayload(song), source)
}

async function castOne(song) {
  const source = song.source || (song.localPath ? 'local' : '')
  try {
    const res = await requestAddToCastQueue(trackPayload(song), source)
    if (res?.reason === 'cancelled') return
    if (res?.already) {
      showToast('已在投屏列表', 'info')
      return
    }
    if (!res?.ok) {
      showToast(res?.reason === 'inactive' ? '当前没有投屏' : '加入投屏失败', 'error')
      return
    }
    showToast(`已加入投屏: ${song.name}`, 'success')
  } catch (e) {
    showToast(e.message || '加入投屏失败', 'error')
  }
}

const castBatchCount = computed(() => (
  selectedCount.value || detailTracks.value.length
))

async function castBatch() {
  if (castBusy.value) return
  const list = selectedCount.value
    ? selectedTracks.value
    : detailTracks.value
  if (!list.length) return
  castBusy.value = true
  try {
    const res = await requestAddManyToCastQueue(
      list.map((s) => ({
        item: trackPayload(s),
        source: s.source || (s.localPath ? 'local' : ''),
      })),
    )
    if (res?.reason === 'cancelled') return
    if (!res?.ok && !res?.added) {
      showToast(
        res?.already ? '所选歌曲已在投屏列表' : (res?.reason === 'inactive' ? '当前没有投屏' : '加入投屏失败'),
        res?.already ? 'info' : 'error',
      )
      return
    }
    showToast(
      res.skipped ? `已加入投屏 ${res.added} 首（跳过 ${res.skipped} 首）` : `已加入投屏 ${res.added} 首`,
      'success',
    )
  } catch (e) {
    showToast(e.message || '加入投屏失败', 'error')
  } finally {
    castBusy.value = false
  }
}

function openPickPlaylist(song) {
  const source = song.source || (song.localPath ? 'local' : '')
  pickPlaylistTracks.value = [trackPayload(song)]
  pickPlaylistSource.value = source
  pickPlaylistExcludeId.value = canEditSelected.value ? selectedId.value : ''
}

function openBatchPickPlaylist() {
  const list = selectedTracks.value
  if (!list.length) {
    showToast('请先勾选要加入的歌曲', 'info')
    return
  }
  pickPlaylistTracks.value = list.map(trackPayload)
  pickPlaylistSource.value = ''
  pickPlaylistExcludeId.value = canEditSelected.value ? selectedId.value : ''
}

function onAddedToPlaylist({ playlist, duplicate, added }) {
  pickPlaylistTracks.value = null
  if (!added) {
    showToast(duplicate ? '所选歌曲已在歌单中' : '未能加入歌单', 'info')
    return
  }
  const name = playlist?.name || ''
  showToast(added === 1 ? `已加入歌单：${name}` : `已加入歌单「${name}」${added} 首`, 'success')
}

function onlineBadgeLabel(song) {
  const label = platformLabel(song.source || '')
  return label && label !== song.source ? label : '网络'
}

function trackTagsText(song) {
  return formatTrackTags({ ...song, album: '' }, { audioSpec: true })
}

function onPlaylistCreated({ playlist }) {
  showCreateModal.value = false
  selectedId.value = playlist.id
  showToast(`已创建歌单：${playlist.name}`, 'success')
  refreshPlaylistCards()
}

function onPlaylistImported({ playlist, total, localMatched }) {
  showCreateModal.value = false
  selectedId.value = playlist?.id || ''
  const localText = localMatched > 0 ? `，已匹配本地 ${localMatched} 首` : ''
  showToast(`已导入 ${total} 首歌曲${localText}`, 'success')
  refreshPlaylistCards()
}

async function syncLocal() {
  if (!canEditSelected.value || syncingLocal.value) return
  syncingLocal.value = true
  try {
    if (!libraryScanned.value) {
      await scanLibrary(api, { resync: true })
    }
    const { matched } = syncPlaylistLocalTracks(selectedId.value)
    if (matched > 0) showToast(`已匹配本地 ${matched} 首`, 'success')
    else showToast('未发现新的本地匹配', 'info')
  } catch (e) {
    showToast(e.message || '同步失败', 'error')
  } finally {
    syncingLocal.value = false
  }
}

async function syncRemote() {
  if (!canEditSelected.value || syncingRemote.value) return
  syncingRemote.value = true
  try {
    const { added, matched } = await refreshImportedPlaylistFromNetwork(api, selectedId.value)
    if (added > 0) {
      const localText = matched > 0 ? `，已匹配本地 ${matched} 首` : ''
      showToast(`网络歌单新增 ${added} 首${localText}`, 'success')
    } else {
      showToast('网络歌单暂无新增歌曲', 'info')
    }
  } catch (e) {
    showToast(e.message || '更新失败', 'error')
  } finally {
    syncingRemote.value = false
  }
}

async function refreshPlaylistCards() {
  cardsLoading.value = true
  try {
    allCards.value = await loadPlaylistCardsFromServer(api)
  } catch {
    allCards.value = buildPlaylistCards([])
  } finally {
    cardsLoading.value = false
  }
}

function openCreate() {
  showCreateModal.value = true
}

function openEdit() {
  if (!canEditSelected.value) return
  showEditModal.value = true
}

function openDedupModal() {
  if (!canEditSelected.value || !detailTracks.value.length) return
  showDedupModal.value = true
}

function confirmDedup({ removeKeys, removed } = {}) {
  if (!canEditSelected.value || !selectedId.value || !removeKeys?.length) {
    showDedupModal.value = false
    return
  }
  dedupBusy.value = true
  try {
    const next = removeTracksFromPlaylist(selectedId.value, removeKeys)
    showDedupModal.value = false
    if (!next) {
      showToast('去重失败', 'error')
      return
    }
    showToast(`已移除重复歌曲 ${removed} 首`, 'success')
    refreshPlaylistCards()
  } finally {
    dedupBusy.value = false
  }
}

function confirmEdit(payload) {
  const pl = updatePlaylist(selectedId.value, payload)
  if (!pl) return
  showEditModal.value = false
  showToast('歌单已更新', 'success')
  refreshPlaylistCards()
}

function removeSong(song) {
  removeTrackFromPlaylist(selectedId.value, song.key)
  showToast('已从歌单移除', 'info')
  refreshPlaylistCards()
}

async function onDeleteSong(song) {
  if (!song || deleteBusy.value) return
  deleteBusy.value = true
  try {
    const result = await confirmDeleteLibraryTrack(song, {
      title: '删除本地文件',
      hint: '文件将被物理删除，并从所有歌单中消失，此操作不可恢复。',
    })
    if (result.noPath) {
      showToast('未找到该歌曲的本地文件', 'error')
      return
    }
    if (result.cancelled) return
    const nextSelected = new Set(selectedDownloadKeys.value)
    nextSelected.delete(song.key)
    selectedDownloadKeys.value = nextSelected
    actionsOpenKey.value = ''
    showToast(`已删除：${song.name}`, 'success')
    await refreshPlaylistCards()
  } catch (e) {
    showToast(e?.message || '删除失败', 'error')
  } finally {
    deleteBusy.value = false
  }
}

function toggleManageMode() {
  manageMode.value = !manageMode.value
  if (manageMode.value) {
    showAllPlaylistCards.value = true
    manageSelectedIds.value = new Set()
  } else {
    manageSelectedIds.value = new Set()
  }
}

function onPlaylistCardClick(card) {
  if (!manageMode.value) {
    selectCard(card)
    return
  }
  if (!isCustomPlaylist(card.id)) {
    showToast('系统歌单不可删除', 'info')
    return
  }
  const next = new Set(manageSelectedIds.value)
  if (next.has(card.id)) next.delete(card.id)
  else next.add(card.id)
  manageSelectedIds.value = next
}

function toggleSelectAllCustom() {
  if (allCustomSelected.value) {
    manageSelectedIds.value = new Set()
    return
  }
  manageSelectedIds.value = new Set(customCards.value.map((c) => c.id))
}

function openDeletePlaylistModal() {
  if (!canEditSelected.value || !selectedCard.value) return
  deleteMode.value = 'single'
  showDeleteModal.value = true
}

function openBatchDelete(mode) {
  deleteMode.value = mode
  const ids = mode === 'empty'
    ? emptyCustomCards.value.map((c) => c.id)
    : mode === 'imported'
      ? importedCustomCards.value.map((c) => c.id)
      : [...manageSelectedIds.value]
  if (!ids.length) {
    showToast(mode === 'empty' ? '没有空歌单' : mode === 'imported' ? '没有导入歌单' : '请先勾选歌单', 'info')
    return
  }
  showDeleteModal.value = true
}

function closeDeleteModal() {
  showDeleteModal.value = false
  deleteMode.value = 'single'
}

async function confirmDeleteAction() {
  if (deleteMode.value === 'single') {
    doDeletePlaylist()
    return
  }
  await doBatchDeletePlaylists()
}

function doDeletePlaylist() {
  const id = selectedId.value
  if (!deletePlaylist(id)) return
  closeDeleteModal()
  refreshPlaylistCards()
  router.push('/library')
}

async function doBatchDeletePlaylists() {
  const ids = pendingDeleteIds.value
  const removed = deletePlaylists(ids)
  closeDeleteModal()
  if (!removed) {
    showToast('没有可删除的歌单', 'info')
    return
  }
  const next = new Set(manageSelectedIds.value)
  for (const id of ids) next.delete(id)
  manageSelectedIds.value = next
  if (ids.includes(selectedId.value)) selectedId.value = ''
  // 先本地刷新，避免等接口期间仍显示已删歌单
  try {
    allCards.value = rebuildPlaylistCardsLocal(allCards.value)
  } catch {
    allCards.value = buildPlaylistCards(libraryTracks.value || [])
  }
  showToast(`已删除 ${removed} 个歌单`, 'success')
  if (!customCards.value.length) manageMode.value = false
  await refreshPlaylistCards()
}

function onSongsAdded(res) {
  if (res.added > 0) showToast(`已添加 ${res.added} 首`, 'success')
  else showToast('所选歌曲已在歌单中', 'info')
  refreshPlaylistCards()
}

function showToast(text, type = 'info') {
  toast.value = { text, type }
  setTimeout(() => { toast.value = null }, 2800)
}

function openFavAlbum(album) {
  if (!album?.id && !album?.name) return
  // 收藏专辑统一进音乐库专辑页；带上网络源便于拉完整曲目
  const artist = String(album.artist || album.author || '').trim()
  const name = String(album.name || '').trim()
  const fromName = name ? encodeAlbumId(artist || '未知艺术家', name) : ''
  const rawId = String(album.id || '').trim()
  const useRaw = rawId && !rawId.startsWith('net:') && !rawId.startsWith('oa-')
  let source = String(album.source || '').trim()
  let netId = String(album.albumId || album.rawAlbumId || '').trim()
  const netMatch = /^net:([^:]+):(.+)$/.exec(rawId)
  if (netMatch) {
    source = source || netMatch[1]
    netId = netId || netMatch[2]
  }
  const query = { id: fromName || (useRaw ? rawId : (fromName || album.id)) }
  if (source && netId) {
    query.source = source
    query.netId = netId
  }
  router.push({ path: '/library/album', query })
}

function openFavArtist(artist) {
  if (!artist?.id && !artist?.name) return
  // 统一进音乐库歌手页；有平台 source 时本页会拉网络歌曲/专辑，不再跳搜索展示页
  const name = String(artist.name || artistFromId(artist.id) || '').trim()
  const localId = name ? artistToId(name) : ''
  const source = String(artist.source || '').trim()
  const netId = String(artist.artistId || '').trim()
    || (/^net:([^:]+):(.+)$/.exec(String(artist.id || ''))?.[2] || '')
  const query = { id: localId || artist.id }
  if (source) {
    query.source = source
    if (netId) query.netId = netId
  }
  router.push({ path: '/library/artist', query })
}

function openHistoryAlbum(album) {
  return openFavAlbum(album)
}

function openHistoryArtist(artist) {
  return openFavArtist(artist)
}

function artistInitial(name) {
  const n = String(name || '').trim()
  if (!n) return '?'
  const first = n[0]
  if (/[a-zA-Z]/.test(first)) return first.toUpperCase()
  return first
}
</script>

<style scoped>
.library-playlists-page { width: 100%; }
.page-header-row {
  display: flex;
  align-items: center;
  gap: 12px;
  margin-bottom: 18px;
  flex-wrap: wrap;
}
.page-title { font-size: 22px; font-weight: 600; flex: 1; }
.manage-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px 14px;
  padding: 10px 12px;
  margin-bottom: 14px;
}
.manage-bar-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  font-size: 13px;
  color: var(--text-secondary);
}
.manage-hint {
  font-size: 12px;
  color: var(--text-muted);
  padding: 2px 8px;
  border-radius: 999px;
  background: var(--bg-input, color-mix(in srgb, var(--text) 5%, transparent));
}
.manage-bar-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.playlist-scroll { margin-bottom: 24px; }
.playlist-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(156px, 1fr));
  gap: 22px 18px;
}
.playlist-card-btn {
  position: relative;
  width: 100%;
  padding: 0;
  border: none;
  background: transparent;
  cursor: pointer;
  border-radius: 0;
  overflow: visible;
  text-align: left;
  min-width: 0;
}
.playlist-card-btn :deep(.size-compact) {
  width: 100%;
}
.playlist-card-btn :deep(.playlist-compact-cover) {
  border-radius: 12px;
  box-shadow: 0 2px 10px rgba(0, 0, 0, 0.12);
}
.playlist-card-btn :deep(.playlist-compact-meta) {
  margin-top: 12px;
}
.playlist-card-btn :deep(.playlist-compact-name) {
  font-size: 16px;
  font-weight: 500;
}
.playlist-card-btn :deep(.playlist-compact-count) {
  font-size: 13px;
}
.playlist-card-btn.active {
  outline: none;
}
.playlist-card-btn.active :deep(.playlist-compact-cover) {
  box-shadow: 0 0 0 2px var(--accent), 0 2px 10px rgba(0, 0, 0, 0.12);
}
.playlist-card-btn.is-manageable.is-checked {
  outline: none;
}
.playlist-card-btn.is-manageable.is-checked :deep(.playlist-compact-cover) {
  box-shadow: 0 0 0 2px var(--accent), 0 2px 10px rgba(0, 0, 0, 0.12);
}
.playlist-card-btn.is-locked {
  opacity: 0.45;
  cursor: not-allowed;
}
.playlist-check {
  position: absolute;
  top: 8px;
  left: 8px;
  z-index: 3;
  width: 20px;
  height: 20px;
  border-radius: 50%;
  border: 2px solid rgba(255, 255, 255, 0.85);
  background: rgba(0, 0, 0, 0.35);
  box-shadow: 0 1px 4px rgba(0, 0, 0, 0.35);
  pointer-events: none;
}
.playlist-check.checked {
  border-color: var(--accent);
  background: var(--accent);
}
.playlist-check.checked::after {
  content: '';
  position: absolute;
  left: 5px;
  top: 2px;
  width: 5px;
  height: 9px;
  border: solid #fff;
  border-width: 0 2px 2px 0;
  transform: rotate(45deg);
}
.detail { padding: 18px; }
.detail-hero {
  display: flex;
  gap: 22px;
  margin-bottom: 22px;
  flex-wrap: nowrap;
  align-items: flex-start;
}
.detail-cover {
  flex-shrink: 0;
}
.detail-info {
  flex: 1;
  min-width: 0;
}
.detail-info-main { min-width: 0; }
.detail-info h2 { margin: 0 0 10px; font-size: 24px; }
.detail-meta { margin: 0 0 12px; color: var(--text-muted); font-size: 13px; }
.detail-dl-hint {
  margin: -4px 0 12px;
  font-size: 12px;
  line-height: 1.5;
  color: var(--text-muted);
}
.detail-action-play {
  margin-top: 4px;
}
.detail-more-toggle { display: none; }
.detail-keep-row { display: none; }
/* 大屏：与「全选本页」同一行，左侧全选、右侧播放+操作 */
.detail-song-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px 16px;
  flex-wrap: wrap;
  margin-bottom: 10px;
}
.detail-toolbar--bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
  margin-left: auto;
  min-width: 0;
}
.detail-toolbar--bar .detail-action-play {
  margin-top: 0;
}
.detail-actions {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
  align-items: center;
}
.detail-empty {
  color: var(--text-muted);
  font-size: 14px;
  padding: 20px 0;
  display: flex;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
}
.fav-tabs {
  display: flex;
  gap: 8px;
  margin: 0 0 16px;
  flex-wrap: wrap;
}
.fav-tab {
  border: 1px solid var(--border);
  background: transparent;
  color: var(--text-secondary);
  border-radius: 999px;
  padding: 6px 14px;
  font-size: 13px;
  cursor: pointer;
}
.fav-tab.active {
  color: var(--accent);
  border-color: var(--accent);
  background: color-mix(in srgb, var(--accent) 12%, transparent);
}
.fav-album-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(156px, 1fr));
  gap: 22px 18px;
}
.fav-album-card,
.fav-artist-wrap {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.album-card {
  border: none;
  background: transparent;
  padding: 0;
  text-align: left;
  cursor: pointer;
  min-width: 0;
}
.album-cover {
  aspect-ratio: 1;
  border-radius: 12px;
  overflow: hidden;
  background: var(--bg-elevated);
  margin-bottom: 12px;
  box-shadow: 0 2px 10px rgba(0, 0, 0, 0.12);
}
.album-name {
  font-size: 15px;
  font-weight: 500;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.album-artist {
  margin-top: 4px;
  font-size: 13px;
  color: var(--text-muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.fav-artist-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(150px, 1fr));
  gap: 14px;
}
.artist-card {
  display: flex;
  flex-direction: column;
  align-items: center;
  text-align: center;
  padding: 16px 12px 14px;
  border-radius: 14px;
  border: 1px solid var(--border-light);
  background: var(--bg-card, var(--bg-elevated));
  cursor: pointer;
  width: 100%;
}
.artist-card-cover {
  width: 86px;
  height: 86px;
  border-radius: 50%;
  overflow: hidden;
  flex-shrink: 0;
  margin-bottom: 10px;
  background: var(--bg-elevated);
  border: 1px solid var(--border-light);
}
.artist-avatar-fallback {
  width: 100%;
  height: 100%;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 30px;
  font-weight: 700;
  color: var(--accent);
  background: var(--accent-muted);
}
.artist-card-name {
  max-width: 100%;
  font-size: 15px;
  font-weight: 650;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.artist-card-meta {
  margin-top: 4px;
  font-size: 12px;
  color: var(--text-muted);
}
.fav-card-unfav {
  align-self: center;
}
@media (max-width: 768px) {
  .fav-album-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 16px 12px; }
}
.track-list-toolbar {
  display: flex;
  align-items: center;
  gap: 12px;
  margin-bottom: 0;
  padding: 0;
  flex-wrap: wrap;
  flex: 1 1 auto;
  min-width: 0;
}
.batch-select-all {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-size: 13px;
  color: var(--text-secondary);
  cursor: pointer;
  user-select: none;
}
.batch-select-all input { accent-color: var(--accent); }
.batch-count { font-size: 13px; color: var(--text-muted); }
.track-check {
  display: inline-flex;
  align-items: center;
  flex-shrink: 0;
  width: 20px;
}
.track-lead {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
}
.track-check input { accent-color: var(--accent); }
.track-check-placeholder { width: 20px; flex-shrink: 0; }
.track-list {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 4px 14px;
}
.track-row {
  display: flex;
  align-items: center;
  gap: 14px;
  min-width: 0;
  padding: 10px 12px;
  border-radius: 12px;
  transition: background 0.15s ease;
}
.track-row:hover,
.track-row.active,
.track-row.hovered {
  background: var(--bg-hover);
}
.track-row.active .track-name { color: var(--accent); }
.track-index { width: 28px; color: var(--text-muted); font-size: 14px; flex-shrink: 0; text-align: center; }
.track-play-count {
  flex-shrink: 0;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  color: var(--accent);
  background: color-mix(in srgb, var(--accent) 14%, transparent);
  border: 1px solid color-mix(in srgb, var(--accent) 28%, transparent);
  white-space: nowrap;
  line-height: 1.3;
}
.track-play-count--inline { display: none; }
.track-play-count--side { margin-left: auto; }
.track-play-count-col {
  flex-shrink: 0;
  min-width: 3.5em;
  display: flex;
  align-items: center;
  justify-content: flex-end;
  margin-right: 8px;
}
.track-play-count--side {
  margin-left: 0;
}
/* 预留最多 5 个图标按钮的宽度，次数标签不随某行多出删除键而左右错位 */
.track-row :deep(.mobile-row-actions) {
  min-width: calc(5 * 34px + 4 * 4px);
  justify-content: flex-end;
}
.track-sub-row {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  margin-top: 2px;
}
.track-sub-row .track-artist {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.rank-tabs {
  display: inline-flex;
  gap: 4px;
  margin: 10px 0 4px;
  padding: 3px;
  border-radius: 999px;
  background: var(--bg-elevated);
  border: 1px solid var(--border);
}
.rank-tab {
  appearance: none;
  border: 0;
  background: transparent;
  color: var(--text-muted);
  font-size: 13px;
  padding: 6px 14px;
  border-radius: 999px;
  cursor: pointer;
}
.rank-tab.active {
  color: var(--text);
  background: var(--bg-card, var(--bg));
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.12);
}
.song-cover-btn {
  position: relative;
  box-sizing: border-box;
  width: 52px;
  height: 52px;
  min-width: 52px;
  max-width: 52px;
  padding: 0;
  border: none;
  border-radius: 10px;
  overflow: visible;
  flex: 0 0 52px;
  background: var(--bg-elevated);
  cursor: pointer;
}
.song-cover-media {
  position: absolute;
  inset: 0;
  border-radius: inherit;
  overflow: hidden;
  background: var(--bg-elevated);
}
.song-cover-media :deep(img),
.song-cover-media :deep(.cover-art),
.song-cover-media :deep(.cover-art img) {
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
}
.song-cover-ripple {
  position: absolute;
  left: 50%;
  top: 50%;
  width: 68%;
  height: 68%;
  border-radius: 50%;
  transform: translate(-50%, -50%) scale(0.3);
  border: 2px solid rgba(125, 211, 252, 0.95);
  box-shadow:
    0 0 0 0 rgba(125, 211, 252, 0.5),
    0 0 18px rgba(125, 211, 252, 0.28);
  background: rgba(125, 211, 252, 0.18);
  opacity: 0;
  pointer-events: none;
  z-index: 3;
}
.song-cover-btn.rippling .song-cover-ripple {
  animation: song-cover-ripple 0.65s cubic-bezier(0.2, 0.7, 0.2, 1);
}
@keyframes song-cover-ripple {
  0% {
    transform: translate(-50%, -50%) scale(0.35);
    opacity: 0.95;
  }
  100% {
    transform: translate(-50%, -50%) scale(2.2);
    opacity: 0;
  }
}
.song-cover-btn img { width: 100%; height: 100%; object-fit: cover; display: block; }
.song-cover-fallback {
  width: 100%;
  height: 100%;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 18px;
  font-weight: 700;
  color: var(--accent);
}
.song-play-overlay {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(0, 0, 0, 0.42);
  color: #fff;
  z-index: 4;
  transition: background 0.18s ease, backdrop-filter 0.18s ease;
  backdrop-filter: saturate(1);
}
.song-play-overlay svg {
  transition: transform 0.22s ease, opacity 0.18s ease;
}
.song-cover-btn.rippling .song-play-overlay {
  background: color-mix(in srgb, var(--accent) 48%, rgba(0, 0, 0, 0.26));
  backdrop-filter: saturate(1.35);
}
.song-cover-btn.rippling .song-play-overlay svg {
  transform: scale(1.28);
}
.track-meta {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.track-name-row {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.track-name {
  font-size: 15px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  flex: 1;
  min-width: 0;
  line-height: 1.3;
}
.track-origin-badge {
  flex-shrink: 0;
  font-size: 11px;
  line-height: 1;
  padding: 3px 6px;
  border-radius: 999px;
  font-weight: 600;
}
.track-origin-badge.local {
  color: #15803d;
  background: rgba(34, 197, 94, 0.14);
}
.track-origin-badge.online {
  color: var(--accent);
  background: var(--accent-muted);
}
.track-artist { font-size: 13px; color: var(--text-muted); line-height: 1.3; }
.track-tags {
  font-size: 12px;
  color: var(--text-muted);
  margin-top: 0;
  line-height: 1.3;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.track-row-actions,
.mobile-row-actions { display: flex; gap: 6px; flex-shrink: 0; align-items: center; }
.dl-wrap { position: relative; display: inline-block; }
.dl-btn:hover { color: var(--success); }
.quality-menu {
  position: fixed;
  z-index: 1100;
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
.batch-dl-wrap { display: inline-block; }
.paced-job-wrap { margin-bottom: 12px; }
.pager {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 12px;
  margin-top: 16px;
  font-size: 13px;
  color: var(--text-muted);
}
.toast {
  position: fixed;
  bottom: 80px;
  right: 24px;
  padding: 10px 20px;
  border-radius: var(--radius);
  font-size: 14px;
  z-index: 1000;
  box-shadow: var(--shadow);
}
.toast.success { background: var(--success); color: #fff; }
.toast.info { background: var(--bg-card); border: 1px solid var(--border); }

.modal-overlay {
  position: fixed;
  inset: 0;
  z-index: 1200;
  background: rgba(0, 0, 0, 0.55);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 20px;
}
.confirm-modal {
  width: min(420px, 100%);
  padding: 22px;
}
.confirm-modal h3 {
  margin: 0 0 12px;
  font-size: 18px;
}
.confirm-text {
  margin: 0 0 20px;
  font-size: 14px;
  line-height: 1.6;
  color: var(--text-secondary);
}
.confirm-actions {
  display: flex;
  justify-content: flex-end;
  gap: 10px;
}

@media (max-width: 1100px) {
  .page-header-row {
    gap: 8px;
    margin-bottom: 12px;
  }
  .page-title { font-size: 18px; }
  /* 非大屏：歌单内歌曲改回单列；封面顶对齐歌名，三行元数据省略 */
  .track-list {
    grid-template-columns: 1fr;
    gap: 4px;
  }
  .track-row {
    align-items: flex-start;
  }
  .track-row :deep(.mobile-row-actions) {
    align-self: center;
    margin-top: 2px;
  }
  .track-sub-row {
    overflow: hidden;
  }
  .track-tags {
    display: block;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  /* 全部歌单页：小卡网格铺开，不再单行横滑 */
  .playlist-scroll {
    margin: 0 0 14px;
    padding: 2px 0 4px;
    overflow: visible;
  }
  .playlist-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(96px, 1fr));
    gap: 12px 10px;
    width: 100%;
    min-width: 0;
    justify-content: stretch;
  }
  .playlist-card-btn {
    width: 100%;
    border-radius: 0;
    overflow: visible;
  }
  .playlist-card-btn :deep(.size-compact) {
    width: 100%;
  }
}

@media (max-width: 768px) {
  .manage-bar {
    flex-direction: column;
    align-items: stretch;
    padding: 10px;
  }
  .manage-bar-actions {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 8px;
  }
  .manage-bar-actions .btn-sm {
    min-height: 36px;
    justify-content: center;
  }
  .manage-bar-actions .btn-danger {
    grid-column: 1 / -1;
  }
  .playlist-card-btn.is-manageable.is-checked {
    outline: none;
  }
  .playlist-card-btn.is-manageable.is-checked :deep(.playlist-compact-cover) {
    box-shadow: 0 0 0 2px var(--accent);
  }
  .playlist-check {
    top: 4px;
    left: 4px;
    width: 18px;
    height: 18px;
  }
  .playlist-check.checked::after {
    left: 4px;
    top: 1px;
    width: 4px;
    height: 8px;
  }
  .detail { padding: 12px; }
  /* 封面 | 标题+播放
     更多 | 下载 / 更新
     ——展开区 3×2—— */
  .detail-hero.is-narrow-hero {
    display: grid;
    grid-template-columns: 88px minmax(0, 1fr);
    grid-template-areas:
      "cover head"
      "more keeps"
      "extra extra";
    align-items: start;
    gap: 8px 12px;
    margin-bottom: 12px;
  }
  .detail-hero.is-narrow-hero .detail-info {
    grid-area: head;
    max-width: none;
    flex: unset;
    min-width: 0;
  }
  .detail-cover {
    grid-area: cover;
    width: 88px;
    height: 88px;
    flex-shrink: 0;
  }
  .detail-info h2 {
    font-size: 16px;
    margin-bottom: 4px;
    line-height: 1.35;
    display: -webkit-box;
    -webkit-line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
  }
  .detail-meta {
    margin-bottom: 8px;
    font-size: 11px;
    line-height: 1.4;
  }
  .detail-dl-hint {
    margin: 0 0 8px;
    font-size: 11px;
  }
  .detail-action-play {
    display: flex;
    width: 100%;
    margin-top: 6px;
    min-height: 32px;
    justify-content: center;
  }
  .detail-more-toggle {
    grid-area: more;
    display: inline-flex;
    width: 100%;
    min-height: 30px;
    padding: 4px 6px;
    font-size: 12px;
    justify-content: center;
  }
  .detail-keep-row {
    grid-area: keeps;
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 6px;
  }
  .detail-keep-row .btn-sm,
  .detail-keep-row .batch-dl-wrap {
    min-width: 0;
    width: 100%;
  }
  .detail-keep-row .btn-sm {
    min-height: 30px;
    padding: 4px 6px;
    font-size: 12px;
    justify-content: center;
  }
  .detail-toolbar--bar { display: none; }
  .detail-song-bar {
    display: block;
    margin-bottom: 8px;
  }
  .detail-actions-more.is-narrow {
    grid-area: extra;
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 6px;
  }
  .detail-actions-more.is-narrow .btn-sm,
  .detail-actions-more.is-narrow .batch-dl-wrap {
    min-width: 0;
    width: 100%;
  }
  .detail-actions-more.is-narrow .btn-sm {
    min-height: 30px;
    padding: 4px 6px;
    font-size: 12px;
    justify-content: center;
    width: 100%;
  }
  .detail-actions-more.is-narrow .batch-dl-wrap .btn-sm,
  .detail-actions-more.is-narrow .batch-dl-wrap .btn-primary {
    width: 100%;
  }
  .detail.is-play-rank .rank-tabs {
    display: flex;
    width: 100%;
    margin: 0 0 8px;
  }
  .detail.is-play-rank .rank-tab {
    flex: 1;
    text-align: center;
    padding: 7px 8px;
    font-size: 12px;
  }
  .detail.is-play-rank .detail-actions {
    margin-bottom: 2px;
  }
  .track-list-toolbar {
    gap: 6px 8px;
    margin-bottom: 8px;
    padding: 0;
  }
  .track-list-toolbar .btn-sm {
    min-height: 32px;
    padding: 4px 10px;
    font-size: 12px;
  }
  .toolbar-join.is-idle { display: none; }
  .batch-select-all { font-size: 12px; }
  .track-row {
    align-items: flex-start;
    gap: 8px;
    padding: 8px 2px;
  }
  .track-lead {
    flex-direction: row;
    align-items: center;
    gap: 6px;
    padding-top: 2px;
  }
  .track-check {
    width: auto;
    display: flex;
    justify-content: center;
  }
  .track-index {
    width: 18px;
    font-size: 12px;
    font-weight: 650;
    line-height: 1;
  }
  .song-cover-btn {
    width: 48px;
    height: 48px;
    min-width: 48px;
    max-width: 48px;
    flex: 0 0 48px;
    border-radius: 8px;
    margin-top: 0;
  }
  .track-meta {
    gap: 1px;
    padding-top: 0;
  }
  .track-name-row {
    min-height: 0;
  }
  .track-name {
    font-size: 14px;
    line-height: 1.25;
  }
  .track-sub-row {
    margin-top: 0;
    gap: 4px;
    overflow: hidden;
  }
  .track-play-count-col,
  .track-play-count--side { display: none; }
  .track-row :deep(.mobile-row-actions) {
    min-width: 0;
    align-self: center;
    margin-top: 4px;
  }
  .track-play-count--inline {
    display: inline-flex;
    font-size: 11px;
  }
  .track-origin-badge {
    font-size: 10px;
    padding: 2px 5px;
  }
  .track-artist {
    font-size: 12px;
    line-height: 1.25;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  /* 第三行：文件信息单行省略 */
  .track-tags {
    display: block;
    font-size: 11px;
    line-height: 1.25;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
}
</style>
