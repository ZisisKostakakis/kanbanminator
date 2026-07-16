import { useEffect, useRef, useState, useCallback } from 'react';

interface FlappyKanbanProps {
  onClose: () => void;
}

interface Pipe {
  x: number;
  gapY: number;
  passed: boolean;
}

interface FireParticle {
  x: number;
  y: number;
  vx: number;
  vy: number;
  life: number;
  maxLife: number;
  size: number;
  hue: number;
}

// Physics constants (per second, assuming 60fps baseline)
const TARGET_FPS = 60;
const GRAVITY = 0.5 * TARGET_FPS; // pixels per second squared
const JUMP_FORCE = -8 * TARGET_FPS / 60; // pixels per frame at 60fps equivalent
const PIPE_WIDTH = 60;
const PIPE_GAP = 150;
const PIPE_SPEED = 3 * TARGET_FPS; // pixels per second
const BIRD_SIZE = 50;
const CANVAS_WIDTH = 480;
const CANVAS_HEIGHT = 640;

export function FlappyKanban({ onClose }: FlappyKanbanProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const gameLoopRef = useRef<number | undefined>(undefined);
  const [, setGameState] = useState<'intro' | 'ready' | 'playing' | 'gameover'>('intro');
  const [, setScore] = useState(0);
  const [highScore, setHighScore] = useState(() => {
    const saved = localStorage.getItem('flappy-kanban-highscore');
    return saved ? parseInt(saved, 10) : 0;
  });

  // Game state refs (to avoid stale closures)
  const birdY = useRef(200);
  const birdVelocity = useRef(0);
  const pipes = useRef<Pipe[]>([]);
  const scoreRef = useRef(0);
  const gameStateRef = useRef<'intro' | 'ready' | 'playing' | 'gameover'>('intro');
  const fireParticles = useRef<FireParticle[]>([]);
  const introScale = useRef(0);
  const introRotation = useRef(0);
  const birdRotation = useRef(0);
  const iconImage = useRef<HTMLImageElement | null>(null);
  const wingFrame = useRef(0);
  const frameCount = useRef(0);
  const lastTimeRef = useRef(0);
  const wingAnimTime = useRef(0);

  // Load the icon image
  useEffect(() => {
    const img = new Image();
    img.src = '/kanbanminator-icon.png';
    img.onload = () => {
      iconImage.current = img;
    };
  }, []);

  const resetGame = useCallback(() => {
    birdY.current = 200;
    birdVelocity.current = 0;
    pipes.current = [];
    scoreRef.current = 0;
    birdRotation.current = 0;
    wingFrame.current = 0;
    frameCount.current = 0;
    wingAnimTime.current = 0;
    lastTimeRef.current = 0;
    fireParticles.current = [];
    introScale.current = 0;
    introRotation.current = 0;
    setScore(0);
    setGameState('intro');
    gameStateRef.current = 'intro';
  }, []);

  const jump = useCallback(() => {
    if (gameStateRef.current === 'intro') {
      setGameState('ready');
      gameStateRef.current = 'ready';
    } else if (gameStateRef.current === 'ready') {
      setGameState('playing');
      gameStateRef.current = 'playing';
      birdVelocity.current = JUMP_FORCE;
    } else if (gameStateRef.current === 'playing') {
      birdVelocity.current = JUMP_FORCE;
    } else if (gameStateRef.current === 'gameover') {
      resetGame();
    }
  }, [resetGame]);

  // Handle keyboard and click
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.code === 'Space' || e.code === 'ArrowUp') {
        e.preventDefault();
        jump();
      }
      if (e.code === 'Escape') {
        onClose();
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [jump, onClose]);

  // Game loop
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    // Set up high-DPI canvas
    const dpr = window.devicePixelRatio || 1;
    canvas.width = CANVAS_WIDTH * dpr;
    canvas.height = CANVAS_HEIGHT * dpr;
    canvas.style.width = `${CANVAS_WIDTH}px`;
    canvas.style.height = `${CANVAS_HEIGHT}px`;
    ctx.scale(dpr, dpr);
    
    // Enable image smoothing for better icon quality
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';

    const gameLoop = (timestamp: number) => {
      // Calculate delta time (in seconds)
      if (lastTimeRef.current === 0) lastTimeRef.current = timestamp;
      const deltaTime = Math.min((timestamp - lastTimeRef.current) / 1000, 0.1); // Cap at 100ms to prevent huge jumps
      lastTimeRef.current = timestamp;
      
      const width = CANVAS_WIDTH;
      const height = CANVAS_HEIGHT;

      // Clear canvas with gradient background
      const gradient = ctx.createLinearGradient(0, 0, 0, height);
      gradient.addColorStop(0, '#1a1a2e');
      gradient.addColorStop(1, '#16213e');
      ctx.fillStyle = gradient;
      ctx.fillRect(0, 0, width, height);

      // Draw stars
      ctx.fillStyle = 'rgba(255, 255, 255, 0.5)';
      for (let i = 0; i < 50; i++) {
        const x = (i * 137) % width;
        const y = (i * 97) % height;
        ctx.beginPath();
        ctx.arc(x, y, 1, 0, Math.PI * 2);
        ctx.fill();
      }

      // INTRO STATE - Epic fire animation
      if (gameStateRef.current === 'intro') {
        // Animate intro scale (zoom in effect) - 1.2 units per second
        introScale.current = Math.min(introScale.current + 1.2 * deltaTime, 1);
        introRotation.current += 30 * deltaTime;
        
        // Spawn fire particles (spawn rate based on time, ~24 per second)
        if (Math.random() < 24 * deltaTime) {
          const angle = Math.random() * Math.PI * 2;
          const distance = 80 + Math.random() * 40;
          fireParticles.current.push({
            x: width / 2 + Math.cos(angle) * distance,
            y: height / 2 + Math.sin(angle) * distance,
            vx: (Math.random() - 0.5) * 180, // pixels per second
            vy: -120 - Math.random() * 240, // pixels per second
            life: 1,
            maxLife: 0.5 + Math.random() * 0.5,
            size: 8 + Math.random() * 16,
            hue: 20 + Math.random() * 30, // Orange to red
          });
        }
        
        // Update and draw fire particles
        fireParticles.current = fireParticles.current.filter(p => p.life > 0);
        fireParticles.current.forEach(p => {
          p.x += p.vx * deltaTime;
          p.y += p.vy * deltaTime;
          p.vy -= 180 * deltaTime; // Float upward (acceleration)
          p.life -= (1.2 / p.maxLife) * deltaTime;
          p.size *= Math.pow(0.3, deltaTime); // Shrink over time
          
          // Draw fire particle
          const alpha = p.life;
          const gradient = ctx.createRadialGradient(p.x, p.y, 0, p.x, p.y, p.size);
          gradient.addColorStop(0, `hsla(${p.hue}, 100%, 70%, ${alpha})`);
          gradient.addColorStop(0.4, `hsla(${p.hue - 10}, 100%, 50%, ${alpha * 0.8})`);
          gradient.addColorStop(1, `hsla(${p.hue - 20}, 100%, 30%, 0)`);
          
          ctx.fillStyle = gradient;
          ctx.beginPath();
          ctx.arc(p.x, p.y, p.size, 0, Math.PI * 2);
          ctx.fill();
        });
        
        // Draw fire ring around icon (use timestamp for consistent animation speed)
        const timeSeconds = timestamp / 1000;
        const ringSize = 100 * introScale.current;
        for (let i = 0; i < 20; i++) {
          const angle = (i / 20) * Math.PI * 2 + introRotation.current * 0.02;
          const wobble = Math.sin(timeSeconds * 6 + i) * 10;
          const x = width / 2 + Math.cos(angle) * (ringSize + wobble);
          const y = height / 2 + Math.sin(angle) * (ringSize + wobble);
          
          const flameSize = 15 + Math.sin(timeSeconds * 12 + i * 0.5) * 8;
          const flameGradient = ctx.createRadialGradient(x, y, 0, x, y, flameSize);
          flameGradient.addColorStop(0, 'rgba(255, 255, 200, 0.9)');
          flameGradient.addColorStop(0.3, 'rgba(255, 150, 50, 0.7)');
          flameGradient.addColorStop(0.7, 'rgba(255, 50, 0, 0.4)');
          flameGradient.addColorStop(1, 'rgba(100, 0, 0, 0)');
          
          ctx.fillStyle = flameGradient;
          ctx.beginPath();
          ctx.arc(x, y, flameSize, 0, Math.PI * 2);
          ctx.fill();
        }
        
        // Draw large icon in center
        const iconSize = 120 * introScale.current;
        const bounce = Math.sin(timeSeconds * 3) * 5;
        
        ctx.save();
        ctx.translate(width / 2, height / 2 + bounce);
        
        // Glow effect
        ctx.shadowColor = 'rgba(255, 100, 0, 0.8)';
        ctx.shadowBlur = 40;
        
        // Draw icon background
        ctx.fillStyle = 'rgba(0, 0, 0, 0.5)';
        ctx.beginPath();
        ctx.roundRect(-iconSize / 2 - 5, -iconSize / 2 - 5, iconSize + 10, iconSize + 10, 16);
        ctx.fill();
        
        if (iconImage.current) {
          // Clip to rounded rectangle
          ctx.beginPath();
          ctx.roundRect(-iconSize / 2, -iconSize / 2, iconSize, iconSize, 12);
          ctx.clip();
          
          ctx.drawImage(
            iconImage.current,
            -iconSize / 2,
            -iconSize / 2,
            iconSize,
            iconSize
          );
        }
        ctx.restore();
        
        // Draw title
        ctx.shadowColor = 'rgba(255, 100, 0, 0.8)';
        ctx.shadowBlur = 20;
        ctx.fillStyle = '#fff';
        ctx.font = 'bold 36px system-ui';
        ctx.textAlign = 'center';
        ctx.fillText('KANBANMINATOR', width / 2, height / 2 + iconSize / 2 + 50);
        
        ctx.shadowBlur = 0;
        ctx.fillStyle = 'rgba(255, 200, 100, 0.9)';
        ctx.font = '18px system-ui';
        ctx.fillText('Click to unleash the game!', width / 2, height / 2 + iconSize / 2 + 85);
        
        ctx.fillStyle = 'rgba(255, 255, 255, 0.5)';
        ctx.font = '14px system-ui';
        ctx.fillText('Press ESC to escape... if you can', width / 2, height / 2 + iconSize / 2 + 115);
        
        frameCount.current++;
        gameLoopRef.current = requestAnimationFrame(gameLoop);
        return;
      }

      if (gameStateRef.current === 'playing') {
        // Update bird physics (using delta time)
        birdVelocity.current += GRAVITY * deltaTime;
        birdY.current += birdVelocity.current * deltaTime * TARGET_FPS;
        
        // Update bird rotation based on velocity
        birdRotation.current = Math.min(Math.max(birdVelocity.current * 20, -30), 90);

        // Spawn pipes
        if (pipes.current.length === 0 || pipes.current[pipes.current.length - 1].x < width - 200) {
          const gapY = 100 + Math.random() * (height - 250);
          pipes.current.push({ x: width, gapY, passed: false });
        }

        // Update pipes
        pipes.current = pipes.current.filter(pipe => pipe.x > -PIPE_WIDTH);
        pipes.current.forEach(pipe => {
          pipe.x -= PIPE_SPEED * deltaTime;

          // Score
          if (!pipe.passed && pipe.x + PIPE_WIDTH < 100) {
            pipe.passed = true;
            scoreRef.current++;
            setScore(scoreRef.current);
          }
        });

        // Collision detection
        const birdLeft = 100 - BIRD_SIZE / 2;
        const birdRight = 100 + BIRD_SIZE / 2;
        const birdTop = birdY.current - BIRD_SIZE / 2;
        const birdBottom = birdY.current + BIRD_SIZE / 2;

        // Ground/ceiling collision
        if (birdTop < 0 || birdBottom > height) {
          gameStateRef.current = 'gameover';
          setGameState('gameover');
          if (scoreRef.current > highScore) {
            setHighScore(scoreRef.current);
            localStorage.setItem('flappy-kanban-highscore', scoreRef.current.toString());
          }
        }

        // Pipe collision
        for (const pipe of pipes.current) {
          const pipeLeft = pipe.x;
          const pipeRight = pipe.x + PIPE_WIDTH;
          const gapTop = pipe.gapY;
          const gapBottom = pipe.gapY + PIPE_GAP;

          if (birdRight > pipeLeft && birdLeft < pipeRight) {
            if (birdTop < gapTop || birdBottom > gapBottom) {
              gameStateRef.current = 'gameover';
              setGameState('gameover');
              if (scoreRef.current > highScore) {
                setHighScore(scoreRef.current);
                localStorage.setItem('flappy-kanban-highscore', scoreRef.current.toString());
              }
              break;
            }
          }
        }
      }

      // Draw pipes with gradient
      pipes.current.forEach(pipe => {
        const pipeGradient = ctx.createLinearGradient(pipe.x, 0, pipe.x + PIPE_WIDTH, 0);
        pipeGradient.addColorStop(0, '#4ade80');
        pipeGradient.addColorStop(0.5, '#22c55e');
        pipeGradient.addColorStop(1, '#16a34a');
        
        ctx.fillStyle = pipeGradient;
        
        // Top pipe
        ctx.fillRect(pipe.x, 0, PIPE_WIDTH, pipe.gapY);
        // Pipe cap
        ctx.fillRect(pipe.x - 5, pipe.gapY - 20, PIPE_WIDTH + 10, 20);
        
        // Bottom pipe
        ctx.fillRect(pipe.x, pipe.gapY + PIPE_GAP, PIPE_WIDTH, height - pipe.gapY - PIPE_GAP);
        // Pipe cap
        ctx.fillRect(pipe.x - 5, pipe.gapY + PIPE_GAP, PIPE_WIDTH + 10, 20);

        // Pipe shine
        ctx.fillStyle = 'rgba(255, 255, 255, 0.2)';
        ctx.fillRect(pipe.x + 5, 0, 10, pipe.gapY);
        ctx.fillRect(pipe.x + 5, pipe.gapY + PIPE_GAP, 10, height - pipe.gapY - PIPE_GAP);
      });

      // Update animation frame (time-based wing flapping)
      wingAnimTime.current += deltaTime;
      // Wing flaps ~10 times per second (every 0.1 seconds change frame)
      wingFrame.current = Math.floor(wingAnimTime.current * 10) % 4;

      // Draw bird (Kanbanminator icon) with wings
      ctx.save();
      ctx.translate(100, birdY.current);
      ctx.rotate((birdRotation.current * Math.PI) / 180);

      // Wing animation offsets (creates flapping motion)
      const wingPositions = [0, -8, -12, -8]; // up positions for each frame
      const wingOffset = wingPositions[wingFrame.current];
      const wingFlap = gameStateRef.current === 'playing' ? wingOffset : -4;

      // Draw wings (behind the body)
      const wingWidth = 28;
      const wingHeight = 18;
      
      // Left wing
      ctx.save();
      ctx.translate(-BIRD_SIZE / 2 - 5, wingFlap);
      ctx.rotate((-15 + wingFlap * 2) * Math.PI / 180);
      
      // Wing gradient
      const leftWingGradient = ctx.createLinearGradient(0, 0, -wingWidth, 0);
      leftWingGradient.addColorStop(0, '#dc2626');
      leftWingGradient.addColorStop(0.5, '#b91c1c');
      leftWingGradient.addColorStop(1, '#7f1d1d');
      ctx.fillStyle = leftWingGradient;
      
      // Wing shape
      ctx.beginPath();
      ctx.ellipse(-wingWidth / 2, 0, wingWidth / 2, wingHeight / 2, 0, 0, Math.PI * 2);
      ctx.fill();
      
      // Wing highlight
      ctx.fillStyle = 'rgba(255, 255, 255, 0.2)';
      ctx.beginPath();
      ctx.ellipse(-wingWidth / 2, -3, wingWidth / 3, wingHeight / 4, 0, 0, Math.PI * 2);
      ctx.fill();
      
      // Wing feather lines
      ctx.strokeStyle = 'rgba(0, 0, 0, 0.3)';
      ctx.lineWidth = 1;
      for (let i = 0; i < 3; i++) {
        ctx.beginPath();
        ctx.moveTo(-5 - i * 8, -wingHeight / 4);
        ctx.lineTo(-10 - i * 8, wingHeight / 4);
        ctx.stroke();
      }
      ctx.restore();

      // Right wing
      ctx.save();
      ctx.translate(BIRD_SIZE / 2 + 5, wingFlap);
      ctx.rotate((15 - wingFlap * 2) * Math.PI / 180);
      
      const rightWingGradient = ctx.createLinearGradient(0, 0, wingWidth, 0);
      rightWingGradient.addColorStop(0, '#dc2626');
      rightWingGradient.addColorStop(0.5, '#b91c1c');
      rightWingGradient.addColorStop(1, '#7f1d1d');
      ctx.fillStyle = rightWingGradient;
      
      ctx.beginPath();
      ctx.ellipse(wingWidth / 2, 0, wingWidth / 2, wingHeight / 2, 0, 0, Math.PI * 2);
      ctx.fill();
      
      ctx.fillStyle = 'rgba(255, 255, 255, 0.2)';
      ctx.beginPath();
      ctx.ellipse(wingWidth / 2, -3, wingWidth / 3, wingHeight / 4, 0, 0, Math.PI * 2);
      ctx.fill();
      
      ctx.strokeStyle = 'rgba(0, 0, 0, 0.3)';
      ctx.lineWidth = 1;
      for (let i = 0; i < 3; i++) {
        ctx.beginPath();
        ctx.moveTo(5 + i * 8, -wingHeight / 4);
        ctx.lineTo(10 + i * 8, wingHeight / 4);
        ctx.stroke();
      }
      ctx.restore();

      // Draw the icon body with rounded corners and padding
      const iconPadding = 4;
      const cornerRadius = 10;
      const iconSize = BIRD_SIZE - iconPadding * 2;
      
      // Glow effect behind icon
      ctx.shadowColor = 'rgba(239, 68, 68, 0.6)';
      ctx.shadowBlur = 15;
      
      // Draw rounded rectangle background
      ctx.fillStyle = 'rgba(0, 0, 0, 0.3)';
      ctx.beginPath();
      ctx.roundRect(
        -BIRD_SIZE / 2,
        -BIRD_SIZE / 2,
        BIRD_SIZE,
        BIRD_SIZE,
        cornerRadius
      );
      ctx.fill();
      ctx.shadowBlur = 0;
      
      if (iconImage.current) {
        // Clip to rounded rectangle for the icon
        ctx.save();
        ctx.beginPath();
        ctx.roundRect(
          -BIRD_SIZE / 2 + iconPadding / 2,
          -BIRD_SIZE / 2 + iconPadding / 2,
          BIRD_SIZE - iconPadding,
          BIRD_SIZE - iconPadding,
          cornerRadius - 2
        );
        ctx.clip();
        
        ctx.drawImage(
          iconImage.current,
          -iconSize / 2 - iconPadding / 2,
          -iconSize / 2 - iconPadding / 2,
          iconSize + iconPadding,
          iconSize + iconPadding
        );
        ctx.restore();
        
        // Add subtle border
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.3)';
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.roundRect(
          -BIRD_SIZE / 2 + 1,
          -BIRD_SIZE / 2 + 1,
          BIRD_SIZE - 2,
          BIRD_SIZE - 2,
          cornerRadius - 1
        );
        ctx.stroke();
      } else {
        // Fallback circle
        ctx.fillStyle = '#f59e0b';
        ctx.beginPath();
        ctx.arc(0, 0, BIRD_SIZE / 2, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();

      // Draw score
      ctx.fillStyle = 'white';
      ctx.font = 'bold 48px system-ui';
      ctx.textAlign = 'center';
      ctx.shadowColor = 'rgba(0, 0, 0, 0.5)';
      ctx.shadowBlur = 4;
      ctx.fillText(scoreRef.current.toString(), width / 2, 60);
      ctx.shadowBlur = 0;

      // Draw instructions or game over
      if (gameStateRef.current === 'ready') {
        ctx.fillStyle = 'rgba(0, 0, 0, 0.5)';
        ctx.fillRect(0, 0, width, height);
        
        ctx.fillStyle = 'white';
        ctx.font = 'bold 32px system-ui';
        ctx.fillText('Flappy Kanbanminator', width / 2, height / 2 - 40);
        ctx.font = '20px system-ui';
        ctx.fillText('Press SPACE or Click to fly', width / 2, height / 2 + 10);
        ctx.fillText('Press ESC to close', width / 2, height / 2 + 40);
        
        if (highScore > 0) {
          ctx.fillStyle = '#fbbf24';
          ctx.font = 'bold 18px system-ui';
          ctx.fillText(`High Score: ${highScore}`, width / 2, height / 2 + 80);
        }
      }

      if (gameStateRef.current === 'gameover') {
        ctx.fillStyle = 'rgba(0, 0, 0, 0.7)';
        ctx.fillRect(0, 0, width, height);
        
        ctx.fillStyle = '#ef4444';
        ctx.font = 'bold 48px system-ui';
        ctx.fillText('Game Over', width / 2, height / 2 - 40);
        
        ctx.fillStyle = 'white';
        ctx.font = 'bold 32px system-ui';
        ctx.fillText(`Score: ${scoreRef.current}`, width / 2, height / 2 + 20);
        
        if (scoreRef.current >= highScore && scoreRef.current > 0) {
          ctx.fillStyle = '#fbbf24';
          ctx.font = 'bold 24px system-ui';
          ctx.fillText('New High Score!', width / 2, height / 2 + 60);
        } else {
          ctx.fillStyle = '#94a3b8';
          ctx.font = '18px system-ui';
          ctx.fillText(`High Score: ${highScore}`, width / 2, height / 2 + 60);
        }
        
        ctx.fillStyle = 'white';
        ctx.font = '18px system-ui';
        ctx.fillText('Click or press SPACE to play again', width / 2, height / 2 + 100);
      }

      gameLoopRef.current = requestAnimationFrame(gameLoop);
    };

    gameLoopRef.current = requestAnimationFrame(gameLoop);

    return () => {
      if (gameLoopRef.current) {
        cancelAnimationFrame(gameLoopRef.current);
      }
    };
  }, [highScore]);

  return (
    <div 
      className="fixed inset-0 z-50 flex items-center justify-center"
      style={{ background: 'rgba(0, 0, 0, 0.8)' }}
      onClick={jump}
    >
      <div className="relative">
        <button
          onClick={(e) => {
            e.stopPropagation();
            onClose();
          }}
          className="absolute -top-12 right-0 text-white hover:text-gray-300 transition-colors"
        >
          <svg className="w-8 h-8" fill="none" viewBox="0 0 24 24" stroke="currentColor">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
          </svg>
        </button>
        <canvas
          ref={canvasRef}
          className="rounded-xl shadow-2xl"
          style={{ 
            cursor: 'pointer',
            width: CANVAS_WIDTH,
            height: CANVAS_HEIGHT,
          }}
        />
      </div>
    </div>
  );
}
