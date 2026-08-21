import { describe, it, expect } from 'vitest';
import {
  normalizeInstagramProfile,
  normalizeInstagramPost,
  normalizeInstagramComment,
} from '../connectors/instagram/normalizer.js';

describe('Instagram Data Normalizer', () => {
  const sourceId = '444c1809-5a50-4ff6-9cb3-07971775eb82';
  const actorId = '555c1809-5a50-4ff6-9cb3-07971775eb83';
  const contentId = '666c1809-5a50-4ff6-9cb3-07971775eb84';

  describe('Profile Normalization', () => {
    it('should normalize a complete Instagram profile successfully', () => {
      const rawProfile = {
        id: '12345678',
        username: 'gisele',
        fullName: 'Gisele Bündchen',
        biography: 'Model and activist. 🌿',
        externalUrl: 'https://gisele.com',
        profilePicUrlHD: 'https://avatar.hd.url/gisele.jpg',
        followersCount: 22000000,
        followsCount: 500,
        postsCount: 1500,
        isVerified: true,
        isPrivate: false,
        isBusinessAccount: true,
        businessCategoryName: 'Creators & Celebrities',
      };

      const actor = normalizeInstagramProfile(rawProfile, sourceId);

      expect(actor.source_id).toBe(sourceId);
      expect(actor.external_id).toBe('12345678');
      expect(actor.platform_username).toBe('gisele');
      expect(actor.display_name).toBe('Gisele Bündchen');
      expect(actor.bio).toBe('Model and activist. 🌿');
      expect(actor.profile_url).toBe('https://www.instagram.com/gisele/');
      expect(actor.avatar_url).toBe('https://avatar.hd.url/gisele.jpg');
      expect(actor.is_verified).toBe(true);
      expect(actor.current_followers).toBe(22000000);
      expect(actor.current_following).toBe(500);
      expect(actor.current_posts_count).toBe(1500);
      expect(actor.platform_data).toEqual({
        isPrivate: false,
        isBusinessAccount: true,
        businessCategoryName: 'Creators & Celebrities',
        externalUrl: 'https://gisele.com',
      });
    });

    it('should fallback to username if id is missing, and build fallback profile URL', () => {
      const rawProfile = {
        username: 'some_user',
        fullName: 'Some User',
      };

      const actor = normalizeInstagramProfile(rawProfile, sourceId);
      expect(actor.external_id).toBe('some_user');
      expect(actor.profile_url).toBe('https://www.instagram.com/some_user/');
      expect(actor.bio).toBeNull();
      expect(actor.current_followers).toBeNull();
    });

    it('should throw error if both id and username are missing', () => {
      const rawProfile = {
        fullName: 'Invalid Profile',
      };
      expect(() => normalizeInstagramProfile(rawProfile, sourceId)).toThrow();
    });
  });

  describe('Post Normalization', () => {
    it('should normalize a standard image post', () => {
      const rawPost = {
        id: 'post_123',
        shortCode: 'C_post123',
        url: 'https://www.instagram.com/p/C_post123/',
        caption: 'Hello world #firstpost @friend',
        type: 'Image',
        displayUrl: 'https://media.url/img.jpg',
        likesCount: 1500,
        commentsCount: 30,
        timestamp: '2026-08-20T19:30:00.000Z',
        ownerId: 'owner_123',
        ownerUsername: 'testowner',
      };

      const content = normalizeInstagramPost(rawPost, sourceId, actorId);

      expect(content.source_id).toBe(sourceId);
      expect(content.actor_id).toBe(actorId);
      expect(content.external_id).toBe('post_123');
      expect(content.content_type).toBe('post');
      expect(content.url).toBe('https://www.instagram.com/p/C_post123/');
      expect(content.body).toBe('Hello world #firstpost @friend');
      expect(content.hashtags).toEqual(['firstpost']);
      expect(content.mentions).toEqual(['friend']);
      expect(content.media_type).toBe('image');
      expect(content.media_urls).toContain('https://media.url/img.jpg');
      expect(content.current_likes).toBe(1500);
      expect(content.current_comments_count).toBe(30);
      expect(content.published_at).toBeInstanceOf(Date);
      expect(content.published_at?.toISOString()).toBe('2026-08-20T19:30:00.000Z');
      expect(content.platform_data).toEqual({
        shortCode: 'C_post123',
        locationName: null,
        locationId: null,
        ownerId: 'owner_123',
        ownerUsername: 'testowner',
      });
    });

    it('should normalize a video post and detect a reel correctly', () => {
      const rawPost = {
        id: 'reel_123',
        shortCode: 'C_reel123',
        url: 'https://www.instagram.com/reel/C_reel123/',
        type: 'Video',
        videoUrl: 'https://media.url/video.mp4',
        videoDuration: 15,
        videoViewCount: 45000,
      };

      const content = normalizeInstagramPost(rawPost, sourceId, actorId);

      expect(content.content_type).toBe('reel');
      expect(content.media_type).toBe('video');
      expect(content.media_urls).toContain('https://media.url/video.mp4');
      expect(content.current_views).toBe(45000);
    });

    it('should extract hashtags and mentions from caption if fields are not present in payload', () => {
      const rawPost = {
        id: 'post_888',
        shortCode: 'C_post888',
        caption: 'Loving this weather! #sun #beach @buddy @pal',
      };

      const content = normalizeInstagramPost(rawPost, sourceId, actorId);
      expect(content.hashtags).toEqual(['sun', 'beach']);
      expect(content.mentions).toEqual(['buddy', 'pal']);
    });
  });

  describe('Comment Normalization', () => {
    it('should normalize a comment correctly', () => {
      const rawComment = {
        id: 'comment_999',
        text: 'This is amazing!',
        timestamp: '2026-08-20T19:40:00.000Z',
        likesCount: 15,
        ownerId: 'author_888',
        ownerUsername: 'fan_user',
        repliesCount: 2,
        postId: 'post_123',
      };

      const interaction = normalizeInstagramComment(rawComment, sourceId, contentId, actorId);

      expect(interaction.source_id).toBe(sourceId);
      expect(interaction.content_id).toBe(contentId);
      expect(interaction.actor_id).toBe(actorId);
      expect(interaction.external_id).toBe('comment_999');
      expect(interaction.interaction_type).toBe('comment');
      expect(interaction.body).toBe('This is amazing!');
      expect(interaction.author_external_id).toBe('author_888');
      expect(interaction.author_username).toBe('fan_user');
      expect(interaction.current_likes).toBe(15);
      expect(interaction.published_at?.toISOString()).toBe('2026-08-20T19:40:00.000Z');
      expect(interaction.platform_data).toEqual({
        repliesCount: 2,
        postId: 'post_123',
        postUrl: null,
      });
    });
  });
});
