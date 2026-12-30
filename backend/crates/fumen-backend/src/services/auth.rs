use crate::config::AppConfig;
use crate::db::DbPool;
use crate::models::{EnsembleRecord, MusicRecord, UserRecord, UserSessionRecord};
use crate::schema::{ensembles, user_ensemble_memberships, user_sessions, users};
use crate::schemas::{LoginLinkResponse, UserResponse};
use crate::storage::Storage;
use crate::{
    ACCESS_TOKEN_TTL_SECONDS, AppError, AppRole, AppState, AuthContext, EnsembleRole,
    LAST_SEEN_UPDATE_INTERVAL_SECONDS, LOGIN_LINK_TTL_MINUTES,
};
use axum::http::{HeaderMap, header};
use chrono::{SecondsFormat, Utc};
use diesel::OptionalExtension;
use diesel::prelude::*;
use diesel_async::RunQueryDsl;
use fumen_core::auth as core_auth;
use fumen_core::format_timestamp;
use std::collections::HashSet;

#[derive(Debug, serde::Serialize, serde::Deserialize)]
struct RefreshTokenClaims {
    sub: String,
    iat: i64,
}

#[derive(Debug, serde::Serialize, serde::Deserialize)]
pub(crate) struct AccessTokenClaims {
    pub(crate) sub: String,
    pub(crate) sid: String,
    pub(crate) exp: i64,
    pub(crate) iat: i64,
}

pub(crate) async fn find_user_by_id(db: &DbPool, id: &str) -> Result<Option<UserRecord>, AppError> {
    let mut conn = db.get().await?;
    Ok(users::table
        .find(id)
        .select(UserRecord::as_select())
        .first(&mut conn)
        .await
        .optional()?)
}

pub(crate) async fn find_user_by_username(
    db: &DbPool,
    username: &str,
) -> Result<Option<UserRecord>, AppError> {
    let mut conn = db.get().await?;
    Ok(users::table
        .filter(users::username.eq(username))
        .select(UserRecord::as_select())
        .first(&mut conn)
        .await
        .optional()?)
}

pub(crate) async fn find_session_by_token(
    db: &DbPool,
    session_token: &str,
) -> Result<Option<UserSessionRecord>, AppError> {
    let mut conn = db.get().await?;
    Ok(user_sessions::table
        .filter(user_sessions::session_token.eq(session_token))
        .select(UserSessionRecord::as_select())
        .first(&mut conn)
        .await
        .optional()?)
}

/// Records user activity, writing at most once per `LAST_SEEN_UPDATE_INTERVAL_SECONDS`.
async fn touch_user_last_seen(db: &DbPool, user: &UserRecord) -> Result<(), AppError> {
    let now = Utc::now();
    // Stored timestamps share the same fixed-width UTC format, so they compare as text.
    let stale_before =
        format_timestamp(now - chrono::Duration::seconds(LAST_SEEN_UPDATE_INTERVAL_SECONDS));
    if user
        .last_seen_at
        .as_deref()
        .is_some_and(|last_seen_at| last_seen_at > stale_before.as_str())
    {
        return Ok(());
    }

    let mut conn = db.get().await?;
    // Re-check staleness in the query so concurrent requests do not all write.
    diesel::update(
        users::table.find(&user.id).filter(
            users::last_seen_at
                .is_null()
                .or(users::last_seen_at.le(&stale_before)),
        ),
    )
    .set(users::last_seen_at.eq(Some(format_timestamp(now))))
    .execute(&mut conn)
    .await?;
    Ok(())
}

pub(crate) async fn require_user_session(
    state: &AppState,
    headers: &HeaderMap,
) -> Result<(UserRecord, UserSessionRecord, i64), AppError> {
    let Some(header_value) = headers.get(header::AUTHORIZATION) else {
        return Err(AppError::unauthorized("Missing Authorization header"));
    };

    let authorization = header_value
        .to_str()
        .map_err(|_| AppError::unauthorized("Invalid Authorization header"))?;
    let token = authorization
        .strip_prefix("Bearer ")
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| AppError::unauthorized("Expected a Bearer token"))?;

    let claims = verify_access_token(token, &state.config.jwt_secret)?;

    let session = find_session_by_token(&state.db_rw, &claims.sid)
        .await?
        .ok_or_else(|| AppError::unauthorized("Session has been revoked"))?;

    let user = find_user_by_username(&state.db_rw, &claims.sub)
        .await?
        .ok_or_else(|| AppError::unauthorized("User not found"))?;

    // Activity tracking is best effort and must not fail the request.
    if let Err(error) = touch_user_last_seen(&state.db_rw, &user).await {
        tracing::warn!(user_id = %user.id, ?error, "failed to update user last seen");
    }

    Ok((user, session, claims.exp))
}

#[tracing::instrument(skip(state, headers))]
pub(crate) async fn build_auth_context(
    state: &AppState,
    headers: &HeaderMap,
) -> Result<AuthContext, AppError> {
    let (user, session, access_token_exp) = require_user_session(state, headers).await?;
    let role = parse_global_role(&user.role)?;
    let all_ensemble_ids = if role.has_global_power() {
        Some(
            fetch_all_ensemble_ids(&state.db_rw)
                .await?
                .into_iter()
                .collect::<HashSet<_>>(),
        )
    } else {
        None
    };
    let managed_ensemble_ids = if let Some(all_ensemble_ids) = &all_ensemble_ids {
        all_ensemble_ids.clone()
    } else {
        fetch_managed_ensemble_ids(&state.db_rw, &user.id)
            .await?
            .into_iter()
            .collect::<HashSet<_>>()
    };
    let editable_ensemble_ids = if let Some(all_ensemble_ids) = &all_ensemble_ids {
        all_ensemble_ids.clone()
    } else {
        fetch_editable_ensemble_ids(&state.db_rw, &user.id)
            .await?
            .into_iter()
            .collect::<HashSet<_>>()
    };

    Ok(AuthContext {
        user,
        session,
        role,
        managed_ensemble_ids,
        editable_ensemble_ids,
        access_token_exp,
    })
}

#[tracing::instrument(skip(state, headers))]
pub(crate) async fn try_build_auth_context(
    state: &AppState,
    headers: &HeaderMap,
) -> Result<Option<AuthContext>, AppError> {
    if headers.get(header::AUTHORIZATION).is_none() {
        return Ok(None);
    }

    build_auth_context(state, headers).await.map(Some)
}

#[tracing::instrument(skip(state, headers))]
pub(crate) async fn require_admin_context(
    state: &AppState,
    headers: &HeaderMap,
) -> Result<AuthContext, AppError> {
    let auth = build_auth_context(state, headers).await?;
    if !auth.can_access_control_room() {
        return Err(AppError::unauthorized("Privileged access is required"));
    }
    Ok(auth)
}

pub(crate) fn parse_global_role(value: &str) -> Result<AppRole, AppError> {
    AppRole::from_str(value)
        .ok_or_else(|| AppError::bad_request("Unknown global role configured for user"))
}

pub(crate) fn resolve_creatable_user_role(
    auth: &AuthContext,
    requested_role: Option<&str>,
) -> Result<AppRole, AppError> {
    let requested = requested_role
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or("user");
    let role = parse_global_role(requested)?;

    match auth.role {
        AppRole::Superadmin | AppRole::Admin => match role {
            AppRole::Admin | AppRole::Manager | AppRole::Editor | AppRole::User => Ok(role),
            AppRole::Superadmin => Err(AppError::bad_request(
                "The seeded superadmin account cannot be created from the UI",
            )),
        },
        AppRole::Manager => {
            if role == AppRole::User {
                Ok(role)
            } else {
                Err(AppError::unauthorized(
                    "Managers can only create standard users",
                ))
            }
        }
        AppRole::Editor | AppRole::User => Err(AppError::unauthorized(
            "You are not allowed to create users",
        )),
    }
}

pub(crate) fn ensure_can_generate_login_link_for_user(
    auth: &AuthContext,
    target_user: &UserRecord,
) -> Result<(), AppError> {
    match auth.role {
        AppRole::Superadmin | AppRole::Admin => Ok(()),
        AppRole::Manager => {
            if target_user.created_by_user_id.as_deref() == Some(auth.user.id.as_str()) {
                Ok(())
            } else {
                Err(AppError::unauthorized(
                    "Managers can only create login links for users they created",
                ))
            }
        }
        AppRole::Editor | AppRole::User => Err(AppError::unauthorized(
            "You are not allowed to create login links for other users",
        )),
    }
}

pub(crate) fn validate_target_membership_role(
    auth: &AuthContext,
    target_user: &UserRecord,
    requested_role: &str,
) -> Result<EnsembleRole, AppError> {
    let target_role = parse_global_role(&target_user.role)?;
    let membership_role = EnsembleRole::from_str(requested_role).ok_or_else(|| {
        AppError::bad_request("Membership role must be 'manager', 'editor', or 'user'")
    })?;

    match target_role {
        AppRole::Superadmin | AppRole::Admin => Err(AppError::bad_request(
            "Admins and superadmins cannot be assigned per-ensemble memberships",
        )),
        AppRole::Manager => {
            if auth.role == AppRole::Manager {
                return Err(AppError::unauthorized(
                    "Managers cannot add or update other managers on ensembles",
                ));
            }
            Ok(membership_role)
        }
        AppRole::Editor => match membership_role {
            EnsembleRole::Editor | EnsembleRole::User => Ok(membership_role),
            EnsembleRole::Manager => Err(AppError::bad_request(
                "Editors can only be assigned as editors or users on ensembles",
            )),
        },
        AppRole::User => match membership_role {
            EnsembleRole::User => Ok(membership_role),
            EnsembleRole::Editor | EnsembleRole::Manager => Err(AppError::bad_request(
                "Standard users can only be assigned as users on ensembles",
            )),
        },
    }
}

pub(crate) fn ensure_can_remove_member_from_ensemble(
    auth: &AuthContext,
    target_user: &UserRecord,
) -> Result<(), AppError> {
    let target_role = parse_global_role(&target_user.role)?;
    if auth.role == AppRole::Manager && target_role == AppRole::Manager {
        return Err(AppError::unauthorized(
            "Managers cannot remove other managers from ensembles",
        ));
    }
    if matches!(target_role, AppRole::Superadmin | AppRole::Admin) {
        return Err(AppError::bad_request(
            "Admins and superadmins do not use per-ensemble memberships",
        ));
    }
    Ok(())
}

pub(crate) fn ensure_can_upload_to_ensemble(
    auth: &AuthContext,
    ensemble_id: &str,
) -> Result<(), AppError> {
    if auth.can_edit_ensemble_scores(ensemble_id) {
        Ok(())
    } else {
        Err(AppError::unauthorized(
            "You can only add scores to ensembles where you have editor access",
        ))
    }
}

pub(crate) fn ensure_can_delete_ensemble(
    auth: &AuthContext,
    ensemble: &EnsembleRecord,
) -> Result<(), AppError> {
    if auth.has_global_power()
        || ensemble.created_by_user_id.as_deref() == Some(auth.user.id.as_str())
        || auth.can_manage_ensemble(&ensemble.id)
    {
        Ok(())
    } else {
        Err(AppError::unauthorized(
            "You can only delete ensembles that you created or manage",
        ))
    }
}

pub(crate) fn ensure_can_delete_music(
    auth: &AuthContext,
    record: &MusicRecord,
) -> Result<(), AppError> {
    if auth.has_global_power() || record.owner_user_id.as_deref() == Some(auth.user.id.as_str()) {
        Ok(())
    } else {
        Err(AppError::unauthorized(
            "You can only delete scores that you own",
        ))
    }
}

pub(crate) fn ensure_can_delete_user(
    auth: &AuthContext,
    target_user: &UserRecord,
) -> Result<(), AppError> {
    let target_role = parse_global_role(&target_user.role)?;
    if target_user.id == auth.user.id {
        return Err(AppError::bad_request("You cannot delete your own account"));
    }

    match auth.role {
        AppRole::Superadmin => {
            if target_role == AppRole::Superadmin {
                Err(AppError::bad_request(
                    "The seeded superadmin account cannot be removed",
                ))
            } else {
                Ok(())
            }
        }
        AppRole::Admin => {
            if matches!(target_role, AppRole::Admin | AppRole::Superadmin) {
                Err(AppError::unauthorized(
                    "Admins cannot remove other admins or the superadmin",
                ))
            } else {
                Ok(())
            }
        }
        AppRole::Manager => {
            if target_user.created_by_user_id.as_deref() == Some(auth.user.id.as_str())
                && target_role == AppRole::User
            {
                Ok(())
            } else {
                Err(AppError::unauthorized(
                    "Managers can only remove standard users they created",
                ))
            }
        }
        AppRole::Editor | AppRole::User => Err(AppError::unauthorized(
            "You are not allowed to delete users",
        )),
    }
}

pub(crate) fn ensure_can_manage_ensemble(
    auth: &AuthContext,
    ensemble_id: &str,
) -> Result<(), AppError> {
    if auth.can_manage_ensemble(ensemble_id) {
        Ok(())
    } else {
        Err(AppError::unauthorized(
            "You can only manage ensembles where you are a manager",
        ))
    }
}

pub(crate) async fn fetch_managed_ensemble_ids(
    db: &DbPool,
    user_id: &str,
) -> Result<Vec<String>, AppError> {
    let mut conn = db.get().await?;
    Ok(user_ensemble_memberships::table
        .filter(user_ensemble_memberships::user_id.eq(user_id))
        .filter(user_ensemble_memberships::role.eq("manager"))
        .order(user_ensemble_memberships::ensemble_id.asc())
        .select(user_ensemble_memberships::ensemble_id)
        .load::<String>(&mut conn)
        .await?)
}

pub(crate) async fn fetch_editable_ensemble_ids(
    db: &DbPool,
    user_id: &str,
) -> Result<Vec<String>, AppError> {
    let mut conn = db.get().await?;
    Ok(user_ensemble_memberships::table
        .filter(user_ensemble_memberships::user_id.eq(user_id))
        .filter(user_ensemble_memberships::role.eq_any(["manager", "editor"]))
        .order(user_ensemble_memberships::ensemble_id.asc())
        .select(user_ensemble_memberships::ensemble_id)
        .load::<String>(&mut conn)
        .await?)
}

pub(crate) async fn fetch_all_ensemble_ids(db: &DbPool) -> Result<Vec<String>, AppError> {
    let mut conn = db.get().await?;
    Ok(ensembles::table
        .order(ensembles::id.asc())
        .select(ensembles::id)
        .load::<String>(&mut conn)
        .await?)
}

pub(crate) async fn user_record_to_response(
    db: &DbPool,
    storage: &Storage,
    record: UserRecord,
) -> Result<UserResponse, AppError> {
    let role = parse_global_role(&record.role)?;
    let (managed_ensemble_ids, editable_ensemble_ids) = if role.has_global_power() {
        let all_ensemble_ids = fetch_all_ensemble_ids(db).await?;
        (all_ensemble_ids.clone(), all_ensemble_ids)
    } else {
        (
            fetch_managed_ensemble_ids(db, &record.id).await?,
            fetch_editable_ensemble_ids(db, &record.id).await?,
        )
    };
    let avatar_url = record
        .avatar_image_key
        .as_deref()
        .and_then(|key| storage.public_url(key))
        .or_else(|| {
            record
                .avatar_image_key
                .as_ref()
                .map(|_| format!("/api/users/{}/avatar", record.id))
        });

    Ok(UserResponse {
        id: record.id,
        username: record.username,
        display_name: record.display_name,
        avatar_url,
        created_at: record.created_at,
        role: role.as_str().to_owned(),
        managed_ensemble_ids,
        editable_ensemble_ids,
        created_by_user_id: record.created_by_user_id,
    })
}

pub(crate) fn auth_context_to_user_response(auth: &AuthContext, storage: &Storage) -> UserResponse {
    let mut managed_ensemble_ids = auth
        .managed_ensemble_ids
        .iter()
        .cloned()
        .collect::<Vec<_>>();
    managed_ensemble_ids.sort();
    let mut editable_ensemble_ids = auth
        .editable_ensemble_ids
        .iter()
        .cloned()
        .collect::<Vec<_>>();
    editable_ensemble_ids.sort();
    let avatar_url = auth
        .user
        .avatar_image_key
        .as_deref()
        .and_then(|key| storage.public_url(key))
        .or_else(|| {
            auth.user
                .avatar_image_key
                .as_ref()
                .map(|_| format!("/api/users/{}/avatar", auth.user.id))
        });

    UserResponse {
        id: auth.user.id.clone(),
        username: auth.user.username.clone(),
        display_name: auth.user.display_name.clone(),
        avatar_url,
        created_at: auth.user.created_at.clone(),
        role: auth.role.as_str().to_owned(),
        managed_ensemble_ids,
        editable_ensemble_ids,
        created_by_user_id: auth.user.created_by_user_id.clone(),
    }
}

#[tracing::instrument(skip(db, config), fields(user_id = %user_id))]
pub(crate) async fn create_login_link(
    db: &DbPool,
    config: &AppConfig,
    user_id: &str,
) -> Result<LoginLinkResponse, AppError> {
    let link = core_auth::create_login_link(db, config, user_id, LOGIN_LINK_TTL_MINUTES)
        .await
        .map_err(AppError::from)?;

    Ok(LoginLinkResponse {
        connection_url: link.connection_url,
        expires_at: link.expires_at,
    })
}

pub(crate) fn sign_refresh_token(session_id: &str, secret: &str) -> Result<String, AppError> {
    let claims = RefreshTokenClaims {
        sub: session_id.to_owned(),
        iat: Utc::now().timestamp(),
    };
    jsonwebtoken::encode(
        &jsonwebtoken::Header::default(),
        &claims,
        &jsonwebtoken::EncodingKey::from_secret(secret.as_bytes()),
    )
    .map_err(|error| {
        AppError::new(
            axum::http::StatusCode::INTERNAL_SERVER_ERROR,
            format!("Failed to sign refresh token: {error}"),
        )
    })
}

pub(crate) fn sign_access_token(
    username: &str,
    session_id: &str,
    secret: &str,
) -> Result<(String, i64), AppError> {
    let now = Utc::now().timestamp();
    let exp = now + ACCESS_TOKEN_TTL_SECONDS;
    let claims = AccessTokenClaims {
        sub: username.to_owned(),
        sid: session_id.to_owned(),
        exp,
        iat: now,
    };
    let token = jsonwebtoken::encode(
        &jsonwebtoken::Header::default(),
        &claims,
        &jsonwebtoken::EncodingKey::from_secret(secret.as_bytes()),
    )
    .map_err(|error| {
        AppError::new(
            axum::http::StatusCode::INTERNAL_SERVER_ERROR,
            format!("Failed to sign access token: {error}"),
        )
    })?;
    Ok((token, exp))
}

pub(crate) fn verify_refresh_token(token: &str, secret: &str) -> Result<String, AppError> {
    let mut validation = jsonwebtoken::Validation::new(jsonwebtoken::Algorithm::HS256);
    validation.validate_exp = false;
    validation.required_spec_claims = HashSet::new();
    jsonwebtoken::decode::<RefreshTokenClaims>(
        token,
        &jsonwebtoken::DecodingKey::from_secret(secret.as_bytes()),
        &validation,
    )
    .map(|data| data.claims.sub)
    .map_err(|error| AppError::unauthorized(format!("Invalid refresh token: {error}")))
}

fn verify_access_token(token: &str, secret: &str) -> Result<AccessTokenClaims, AppError> {
    jsonwebtoken::decode::<AccessTokenClaims>(
        token,
        &jsonwebtoken::DecodingKey::from_secret(secret.as_bytes()),
        &jsonwebtoken::Validation::new(jsonwebtoken::Algorithm::HS256),
    )
    .map(|data| data.claims)
    .map_err(|error| AppError::unauthorized(format!("Invalid or expired access token: {error}")))
}

pub(crate) fn decode_access_token_claims(
    token: &str,
    secret: &str,
) -> Result<AccessTokenClaims, AppError> {
    verify_access_token(token, secret)
}

pub(crate) fn exp_to_timestamp(exp: i64) -> String {
    chrono::DateTime::<Utc>::from_timestamp(exp, 0)
        .unwrap_or_else(Utc::now)
        .to_rfc3339_opts(SecondsFormat::Secs, true)
}
