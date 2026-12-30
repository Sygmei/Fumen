diesel::table! {
    directories (id) {
        id -> Text,
        name -> Text,
        created_at -> Text,
    }
}

diesel::table! {
    ensembles (id) {
        id -> Text,
        name -> Text,
        created_at -> Text,
        created_by_user_id -> Nullable<Text>,
    }
}

diesel::table! {
    musics (id) {
        id -> Text,
        title -> Text,
        subtitle -> Nullable<Text>,
        icon -> Nullable<Text>,
        icon_image_key -> Nullable<Text>,
        filename -> Text,
        content_type -> Text,
        object_key -> Text,
        audio_object_key -> Nullable<Text>,
        audio_status -> Text,
        audio_error -> Nullable<Text>,
        midi_object_key -> Nullable<Text>,
        midi_status -> Text,
        midi_error -> Nullable<Text>,
        musicxml_object_key -> Nullable<Text>,
        musicxml_status -> Text,
        musicxml_error -> Nullable<Text>,
        stems_status -> Text,
        stems_error -> Nullable<Text>,
        public_token -> Text,
        public_id -> Nullable<Text>,
        quality_profile -> Text,
        created_at -> Text,
        directory_id -> Text,
        owner_user_id -> Nullable<Text>,
    }
}

diesel::table! {
    processing_jobs (music_id) {
        music_id -> Text,
        source_object_key -> Text,
        source_filename -> Text,
        quality_profile -> Text,
        status -> Text,
        current_step -> Text,
        attempt -> BigInt,
        max_attempts -> BigInt,
        worker_id -> Nullable<Text>,
        lease_expires_at -> Nullable<Text>,
        heartbeat_at -> Nullable<Text>,
        queued_at -> Text,
        started_at -> Nullable<Text>,
        finished_at -> Nullable<Text>,
        progress_json -> Nullable<Text>,
        error_message -> Nullable<Text>,
    }
}

diesel::table! {
    music_ensemble_links (music_id, ensemble_id) {
        music_id -> Text,
        ensemble_id -> Text,
    }
}

diesel::table! {
    score_annotations (id) {
        id -> Text,
        music_id -> Text,
        user_id -> Text,
        bar_number -> BigInt,
        beat_number -> BigInt,
        instrument -> Text,
        system_y_ratio -> Nullable<Double>,
        comment -> Text,
        created_at -> Text,
    }
}

diesel::table! {
    stems (id) {
        id -> BigInt,
        music_id -> Text,
        track_index -> BigInt,
        track_name -> Text,
        instrument_name -> Text,
        storage_key -> Text,
        size_bytes -> BigInt,
        drum_map_json -> Nullable<Text>,
    }
}

diesel::table! {
    user_ensemble_memberships (user_id, ensemble_id) {
        user_id -> Text,
        ensemble_id -> Text,
        role -> Text,
    }
}

diesel::table! {
    user_login_links (id) {
        id -> Text,
        user_id -> Text,
        token -> Text,
        created_at -> Text,
        expires_at -> Text,
        consumed_at -> Nullable<Text>,
    }
}

diesel::table! {
    user_music_track_playtime (user_id, music_id, track_index) {
        user_id -> Text,
        music_id -> Text,
        track_index -> BigInt,
        total_seconds -> Double,
        updated_at -> Text,
    }
}

diesel::table! {
    user_sessions (id) {
        id -> Text,
        user_id -> Text,
        session_token -> Text,
        created_at -> Text,
        expires_at -> Nullable<Text>,
    }
}

diesel::table! {
    users (id) {
        id -> Text,
        username -> Text,
        created_at -> Text,
        is_superadmin -> Bool,
        role -> Text,
        display_name -> Nullable<Text>,
        avatar_image_key -> Nullable<Text>,
        created_by_user_id -> Nullable<Text>,
        last_seen_at -> Nullable<Text>,
    }
}

diesel::joinable!(music_ensemble_links -> ensembles (ensemble_id));
diesel::joinable!(music_ensemble_links -> musics (music_id));
diesel::joinable!(processing_jobs -> musics (music_id));
diesel::joinable!(score_annotations -> musics (music_id));
diesel::joinable!(score_annotations -> users (user_id));
diesel::joinable!(stems -> musics (music_id));
diesel::joinable!(user_ensemble_memberships -> ensembles (ensemble_id));
diesel::joinable!(user_ensemble_memberships -> users (user_id));
diesel::joinable!(user_login_links -> users (user_id));
diesel::joinable!(user_music_track_playtime -> musics (music_id));
diesel::joinable!(user_music_track_playtime -> users (user_id));
diesel::joinable!(user_sessions -> users (user_id));

diesel::allow_tables_to_appear_in_same_query!(
    directories,
    ensembles,
    musics,
    music_ensemble_links,
    processing_jobs,
    score_annotations,
    stems,
    user_ensemble_memberships,
    user_login_links,
    user_music_track_playtime,
    user_sessions,
    users,
);
