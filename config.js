module.exports = {

  sources: {
    iptvChannels:  'https://iptv-org.github.io/api/channels.json',
    iptvStreams:   'https://iptv-org.github.io/api/streams.json',
    iptvBlocklist: 'https://iptv-org.github.io/api/blocklist.json',
    iptvLogos:     'https://iptv-org.github.io/api/logos.json',
  },

  output: {
    channels:       'feeds/hls/channels.json',
    youtubeTv:      'feeds/youtube/tv.json',
    youtubeWebcams: 'feeds/youtube/webcams.json',
    archive:        'feeds/hls/archive.json',
    dead:           'feeds/hls/dead.json',
    blocked:        'feeds/hls/blocked.json',
    deadLinks:      'feeds/hls/deadLinks.json',
    registry:       'feeds/registry.json',
  },

  schedules: {
    sync:         '0 2 * * 1',
    resurrect:    '0 */4 * * *',
    checkAlive:   '0 */5 * * *',
    checkYoutube: '0 */6 * * *',
    ytProfile:    '0 3 * * 1,4',
  },

  probe: {
    timeoutSeconds:     12,
    retries:            1,
    retryDelaySeconds:  3,
    concurrency:        24,
    segmentConcurrency: 8,
    youtubeConcurrency: 2,
    youtubePaceMs:      500,
    youtubeMinMsPerRequest: 40,
    youtubeMaxAmbiguousRate: 0.15,
    profileConcurrency: 5,
    resolveConcurrency: 5,
    slowThresholdMs:    8000,
    uptimeScoreMin:     30,
  },

  profileCheck: {
    intervalDays: 14,
    resolvePaceMs: 350,
    apiPaceMs: 150,
    dailyUnitAllowance: 1000,
  },

  probeFrequency: {
    noHistory:   0,
    below70:     5,
    from70to80:  7,
    from80to85:  8,
    above85:     10,
  },

  resurrectFrequency: {
    noHistory:          0,
    scoreAbove50:       10,
    scoreAbove20:       20,
    scoreAbove0:        40,
    scoreZeroFewData:   30,
    scoreZeroManyData:  20,
  },

  scoreRecencyWindow: 100,

  sync: {
    mirroredFields: ['logo', 'streamUrls', 'country', 'categories', 'website', 'replaced_by'],
    nameField: 'name',
    defaults: {
      alive:       false,
      probe:       true,
      editName:    true,
      editCountry: true,
    },
  },

  retirement: {
    enabled:       true,
    score0DaysMin: 180,
    output:        'feeds/hls/archive.json',
  },

  pruning: {
    enabled:   true,
    minProbes: 60,
    output:    'feeds/hls/dead.json',
  },

  linkPruning: {
    enabled:       true,
    minProbes:     60,
    aliveScoreMax: 10,
  },

  manualBlocklist: [],

  linkBlocklist: [],

  nameBlocklist: ['Pluto TV'],

  unplayableDomains: [
    'cdn.qd.je',
    'ncdn.telewebion.ir',
    'ott.watch',
    'shd-gcp-live.edgenextcdn.net',
    'sra72yz.s.gy',
    'srs.unsj.edu.ar',
    'telewebion.com',
    'tglmp04',
    'tglmp04.akamaized.net',
    'turnerlive.warnermediacdn.com',
    '40.160.24.53',
    '40.160.24.55',
    '77.46.130.252',
    '78.108.244.134',
    '81.15.109.89',
    '83.228.75.166',
    '88.212.15.29',
    '91.146.94.234',
    '91.201.172.14',
    '91.246.72.88',
    '103.72.101.252',
    '103.175.73.12',
    '103.253.18.58',
    '167.250.126.140',
    '185.9.2.18/chid_139',
    '202.150.161.117',
    '202.169.224.202',
    '206.212.244.63',
    '212.70.131.37',
    '213.91.179.28',


    'Paradise-91/ParaTV/main/streams/equidia/live2',

    // Too flaky
    '181.78.197.59',
    '190.83.2.182',

    // GeoBlocked
    'adpnetworkhd-cmd.github.io',
    'amg12058-c15studio-amg12058c1-lg-us-5787.playouts.now.amagi.tv',
    'rt-nw-novg-htlive.cdn.ngenix.net',
    'rt-nw-spb-htlive.cdn.ngenix.net',
    'rt-sth-krdar-htlive.cdn.ngenix.net',
    's70378.cdn.ngenix.net',
    's91030.cdn.ngenix.net',
    's97982.cdn.ngenix.net',
    'rt-sib-krsk-htlive.cdn.ngenix.net',
    'zabava-htlive.cdn.ngenix.net',

    // Subscription req
    '315e5a5d.ottrast.com/iptv/8XFKA8883W9M5K',
    'cinerama.uz',
    'kazmazpaz.ru',
  ],

  unsupportedVideoCodecs: [
    'hevc', 'h265',
    'mpeg2video', 'mpeg1video',
    'vc1', 'wmv1', 'wmv2', 'wmv3',
    'msmpeg4v1', 'msmpeg4v2', 'msmpeg4v3',
    'flv1', 'rv10', 'rv20', 'rv30', 'rv40',
  ],

  criticalChannels: [
    'live.elheddaftv.com',
    'livesstream.work.gd',
    'jmp2.uk',
    'janya-digimix.akamaized.net',
  ],

}
